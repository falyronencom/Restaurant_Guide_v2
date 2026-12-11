/**
 * @jest-environment node
 */
/*
 * How long a request may take to arrive (lib/request-time-limit.ts), over a
 * real HTTP server and real connections: what is tested is also the Node the
 * tests run on — CI's is of the site's own line. The limit here is LIMIT; that
 * `next start` has it in place is request-time-limit-next.test.ts.
 */
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { BODY_DEADLINE_MS } from '@/lib/partner/request-body';
import { limitRequestTime, REQUEST_TIME_LIMIT_MS } from '@/lib/request-time-limit';

const LIMIT = 200;
/** Long past the limit. */
const LONG = 3 * LIMIT;
/** How long a connection that must be closed is waited for; nothing else closes one here. */
const PATIENCE = 3_000;
jest.setTimeout(20_000);

const realTimeout = setTimeout;
const pause = (ms: number) => new Promise((resolve) => realTimeout(resolve, ms));

/** More than the connection itself takes in, with nobody reading at the other end. */
const BIG = { piece: Buffer.alloc(64 * 1024, 'x'), pieces: 1024 };
let server: Server;
let lift: () => void;
/** The requests the server saw break off, by their addresses, and the errors they did with — as a log has them. */
let brokenOff: string[] = [];
/** The last answer of `…/big`. */
let bigAnswer: ServerResponse | undefined;

/**
 * `…unread…` — a route that leaves the body unread; `…begun…` — that answers when it has read a part of it, and closes
 * it; the others read it all first. `…/late`, `…/big` — how they answer; `…held` — the test does.
 */
async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? '';
  if (url.endsWith('held')) return;
  if (url.includes('begun')) {
    const pieces = req[Symbol.asyncIterator]();
    await pieces.next();
    const answered = once(res, 'finish');
    res.end('the end');
    await answered;
    await pieces.return?.();
    return;
  }
  if (!url.includes('unread')) {
    try {
      let size = 0;
      for await (const chunk of req) size += (chunk as Buffer).length;
      res.setHeader('x-body', size);
    } catch (error) {
      const { name, stack } = error as Error;
      brokenOff.push(`${url}: ${name}; ${stack}`);
      return;
    }
  }
  if (url.endsWith('/big')) {
    bigAnswer = res;
    await pipeline(Readable.from(Array(BIG.pieces).fill(BIG.piece)), res).catch(() => {});
    return;
  }
  if (url.endsWith('/late')) {
    res.write('the first half, ');
    await pause(LONG);
  }
  res.end('the end');
}

beforeAll(async () => {
  lift = limitRequestTime(LIMIT);
  server = createServer((req, res) => void route(req, res));
  server.keepAliveTimeout = 60_000; // Node's own 5 s would close an idle connection within a test
  server.on('upgrade', () => {}); // `next start` has one too
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

afterAll(async () => {
  lift();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

const opened: Socket[] = [];

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  for (const socket of opened.splice(0)) socket.destroy();
  brokenOff = [];
});

/** A connection that sends `text`: what came back, and when it was closed. */
function sender(text: string) {
  const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
  opened.push(socket);
  const began = performance.now();
  const waited = async (over: () => boolean) => {
    const until = performance.now() + PATIENCE;
    while (!over() && sent.closedAfter === undefined && performance.now() < until) await pause(10);
  };
  const sent = {
    socket,
    send: (more: string) => socket.write(more),
    /** The answer, its first part. */
    answer: '',
    received: 0,
    /** ms from its beginning; undefined — it is open. */
    closedAfter: undefined as number | undefined,
    /** The answer, once it has come up to `words`, or once there is nothing more to wait for. */
    async answered(words: string): Promise<string> {
      await waited(() => sent.answer.includes(words));
      return sent.answer;
    },
    async closed(): Promise<number | undefined> {
      await waited(() => false);
      return sent.closedAfter;
    },
  };
  socket.on('data', (data) => {
    sent.received += data.length;
    if (sent.answer.length < 1024) sent.answer += data.toString('latin1');
  });
  socket.on('error', () => {}); // 'close' follows
  socket.on('close', () => {
    sent.closedAfter = performance.now() - began;
  });
  socket.write(text);
  return sent;
}

const head = (method: string, path: string, ...headers: string[]) =>
  [`${method} ${path} HTTP/1.1`, 'Host: localhost', ...headers, '', ''].join('\r\n');

/** A timer may be a little early by another clock. */
const AT_THE_LIMIT = LIMIT - 5;

/** The limit's timer goes by the test from now on — exactly, however busy the machine; all else goes on by itself. */
function takeTheClock(): void {
  jest.useFakeTimers({
    doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'],
  });
}

/** The next request to begin, as the server has it. */
async function begun(): Promise<{ connection: Socket; answer: ServerResponse }> {
  const [req, answer] = (await once(server, 'request')) as [IncomingMessage, ServerResponse];
  return { connection: req.socket, answer };
}

/** Open until `ms` from now by the clock taken, and closed then. */
function expectClosedIn(ms: number, connection: Socket): void {
  jest.advanceTimersByTime(ms - 1);
  expect(connection.destroyed).toBe(false);
  jest.advanceTimersByTime(1);
  expect(connection.destroyed).toBe(true);
}

describe('a request that is not all here by the limit', () => {
  it.each<[string, string, string | undefined]>([
    ['nothing of its body', head('POST', '/form', 'Content-Length: 1000'), undefined],
    ['a part of its body', `${head('POST', '/form', 'Content-Length: 1000')}{"name":`, undefined],
    ['its body a byte at a time', `${head('POST', '/form', 'Content-Length: 1000')}{"name":`, 'x'],
    ['a part of a body of no length', `${head('POST', '/form', 'Transfer-Encoding: chunked')}4\r\n{"na\r\n`, undefined],
    ['a body of no length, a byte at a time', head('POST', '/form', 'Transfer-Encoding: chunked'), '1\r\nx\r\n'],
    ['a part of a GET\'s body', `${head('GET', '/form', 'Content-Length: 1000')}{"name":`, undefined],
  ])('%s: its connection is closed then, nothing is answered', async (_what, text, piece) => {
    const slow = sender(text);
    const going = piece === undefined ? undefined : setInterval(() => slow.send(piece), LIMIT / 10);
    const closedAfter = await slow.closed();
    clearInterval(going);
    expect(closedAfter).toBeGreaterThanOrEqual(AT_THE_LIMIT);
    expect(slow.answer).toBe('');
    // So it is for the route; Next does not log an AbortError.
    expect(brokenOff).toEqual(['/form: AbortError; AbortError: The request took too long to arrive.']);
  });

  it('is let go at the limit — not before, not after', async () => {
    takeTheClock();
    const request = begun();
    sender(`${head('POST', '/form', 'Content-Length: 1000')}{"name":`);
    expectClosedIn(LIMIT, (await request).connection);
  });

  it.each([
    '/unread',
    '/api/partner/media?unread',
    '/api/partner/establishments/an-id/media?unread',
  ])('a body its route leaves unread: the answer is there, the connection is closed all the same — %s', async (path) => {
    const slow = sender(`${head('POST', path, 'Content-Length: 1000')}{"name":`);
    expect(await slow.answered('the end')).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(await slow.closed()).toBeGreaterThanOrEqual(AT_THE_LIMIT);
  });

  it.each([
    '/begun',
    '/api/partner/media?begun',
    '/api/partner/establishments/an-id/media?begun',
  ])('a body its route is done with midway: the answer is there, the connection is closed all the same — %s', async (path) => {
    const slow = sender(`${head('POST', path, 'Content-Length: 1000')}{"name":`);
    expect(await slow.answered('the end')).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(await slow.closed()).toBeDefined();
  });
});

describe('a request that is all here', () => {
  it.each(['/late', '/unread/late'])('is answered as late as it takes: %s', async (path) => {
    const whole = sender(`${head('POST', path, 'Content-Length: 4')}body`);
    expect(await whole.answered('the end')).toContain('the first half, ');
    expect(whole.answer).toContain('the end');
  });

  it.each([
    ['with a body', `${head('POST', '/unread/big', 'Connection: close', 'Content-Length: 4')}body`],
    ['without one', head('GET', '/big', 'Connection: close')],
  ])('is answered to one who is slow to take the answer: a request %s', async (_which, text) => {
    const reader = sender(text);
    reader.socket.pause();
    await pause(LONG);
    expect(bigAnswer?.writableFinished).toBe(false); // the limit is past, and the answer on its way yet
    reader.socket.resume();
    await reader.closed();
    expect(reader.received).toBeGreaterThan(BIG.pieces * BIG.piece.length);
  });

  it('keeps its connection, and the next one on it is answered too', async () => {
    const whole = sender(`${head('POST', '/unread', 'Content-Length: 4')}body`);
    await whole.answered('the end');
    await pause(LONG);
    expect(whole.closedAfter).toBeUndefined();
    whole.answer = '';
    whole.send(`${head('POST', '/form', 'Content-Length: 4')}body`);
    expect(await whole.answered('the end')).toContain('x-body: 4');
  });
});

describe('no timer is left behind', () => {
  /** Of the timers set in `act` for the limit, which are cleared. */
  async function timersCleared(act: () => Promise<unknown>): Promise<boolean[]> {
    const set = jest.spyOn(global, 'setTimeout');
    const clear = jest.spyOn(global, 'clearTimeout');
    await act();
    const cleared = new Set(clear.mock.calls.map(([timer]) => timer));
    return set.mock.calls.flatMap(([, ms], i) => (ms === LIMIT ? [cleared.has(set.mock.results[i].value)] : []));
  }

  it('by a request that is all here', async () => {
    const whole = () => sender(`${head('POST', '/form', 'Content-Length: 4')}body`).answered('the end');
    expect(await timersCleared(whole)).toEqual([true]);
  });

  it('by an upload that is all here when it is answered: there was none', async () => {
    const whole = () => sender(`${head('POST', '/api/partner/media', 'Content-Length: 4')}body`).answered('the end');
    expect(await timersCleared(whole)).toEqual([]);
  });

  it.each([
    ['before the answer', '/form'],
    ['after it', '/unread'],
    ['after it, and the route was done with the request', '/begun'],
  ])('by a visitor who leaves midway, %s', async (_when, path) => {
    const leaving = async () => {
      const visitor = sender(`${head('POST', '/form', 'Content-Length: 4')}body`);
      await visitor.answered('the end');
      visitor.answer = '';
      const second = begun();
      visitor.send(`${head('POST', path, 'Content-Length: 1000')}{"name":`);
      const { connection } = await second;
      if (path !== '/form') await visitor.answered('the end');
      const gone = new Promise((resolve) => connection.once('close', resolve));
      visitor.socket.destroy();
      await gone;
    };
    expect(await timersCleared(leaving)).toEqual([true, true]);
  });

  it('nor is anything on the connection, by one request after another', async () => {
    const request = begun();
    const whole = sender(`${head('POST', '/form', 'Content-Length: 4')}body`);
    const { connection } = await request;
    await whole.answered('the end');
    const listening = connection.listenerCount('close');
    whole.answer = '';
    whole.send(`${head('POST', '/form', 'Content-Length: 4')}body`);
    await whole.answered('the end');
    expect(connection.listenerCount('close')).toBe(listening);
  });
});

describe('the uploads of the cabinet', () => {
  const APP = resolve(__dirname, '..', 'src', 'app');

  /** The addresses of the routes that pass a file on to the API as it comes, by the files of the routes. */
  const uploads = readdirSync(APP, { recursive: true, encoding: 'utf8' })
    .filter((file) => /[\\/]route\.ts$/.test(file))
    .filter((file) => readFileSync(join(APP, file), 'utf8').includes('proxyMediaUpload('))
    .map((file) => `/${relative(APP, join(APP, file, '..')).replaceAll('\\', '/').replace(/\[\w+\]/g, 'an-id')}`);

  it('are the two this test knows of', () => {
    expect(uploads.sort()).toEqual(['/api/partner/establishments/an-id/media', '/api/partner/media']);
  });

  it('take as long as they take', async () => {
    const sent = uploads
      .flatMap((path) => [path, `${path}?a=b`])
      .map((path) => ({ path, upload: sender(`${head('POST', path, 'Content-Length: 8')}half`) }));
    await pause(LONG);
    expect(sent.filter(({ upload }) => upload.closedAfter !== undefined).map(({ path }) => path)).toEqual([]);
    for (const { upload } of sent) upload.send('half');
    for (const { upload } of sent) expect(await upload.answered('the end')).toContain('x-body: 8');
  });

  it.each(uploads)('but only until they are answered: what is left then has the limit — %s', async (path) => {
    takeTheClock();
    const request = begun();
    sender(`${head('POST', `${path}?held`, 'Content-Length: 8')}half`);
    const { connection, answer } = await request;
    jest.advanceTimersByTime(10 * LIMIT);
    const answered = once(answer, 'finish');
    answer.end('the end');
    await answered;
    expectClosedIn(LIMIT, connection);
  });

  it.each(uploads)('answered midway, and all here by then, leave the connection to the next one — %s', async (path) => {
    takeTheClock();
    const upload = sender(`${head('POST', `${path}?unread`, 'Content-Length: 8')}half`);
    await upload.answered('the end');
    jest.advanceTimersByTime(LIMIT - 1);
    upload.answer = '';
    const next = begun();
    upload.send(`half${head('POST', path, 'Content-Length: 8')}half`);
    const { connection } = await next;
    jest.advanceTimersByTime(10 * LIMIT);
    expect(connection.destroyed).toBe(false);
    upload.send('half');
    expect(await upload.answered('the end')).toContain('x-body: 8');
  });

  it('and nothing else does', async () => {
    const sent = [
      'GET /api/partner/media',
      'POST /api/partner/media/more',
      'POST /api/partner/mediator',
      'POST /other/api/partner/media',
      'POST /other?/api/partner/media',
      'POST /api/partner/establishments/media',
      'POST /api/partner/establishments/an-id/media/more',
      'POST /api/partner/establishments/an-id/more/media',
      'POST /api/partner/establishments/an-id/update',
    ].map((what) => {
      const [method, path] = what.split(' ');
      return { what, request: sender(`${head(method, path, 'Content-Length: 8')}half`) };
    });
    for (const { request } of sent) await request.closed();
    expect(sent.filter(({ request }) => request.closedAfter === undefined).map(({ what }) => what)).toEqual([]);
  });
});

it('a connection that asks to go on in another protocol is closed', async () => {
  await sender(head('GET', '/')).answered('the end'); // by its first request a server becomes known
  const other = sender(head('GET', '/', 'Connection: Upgrade', 'Upgrade: websocket'));
  expect(await other.closed()).toBeDefined();
  expect(other.answer).toBe('');
});

it('the limit is 30 s — more than a route gives a body it reads', () => {
  expect(REQUEST_TIME_LIMIT_MS).toBe(30_000);
  expect(REQUEST_TIME_LIMIT_MS).toBeGreaterThan(BODY_DEADLINE_MS);
});

it('what goes wrong in it stays in it, with one line in the log', async () => {
  // Thrown on, it would be nobody's to catch, and fail this test (jest-circus listens for such).
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const requests = channel('http.server.request.start');
  requests.publish({ request: {} }); // not what Node gives
  requests.publish(undefined);
  await pause(0);
  expect(log.mock.calls).toEqual([['[request-time-limit] off:', expect.any(String)]]);

  const slow = sender(head('POST', '/form', 'Content-Length: 1000'));
  expect(await slow.closed()).toBeGreaterThanOrEqual(AT_THE_LIMIT);
});

describe('register() of instrumentation.ts', () => {
  /** Calls it as Next does on such a site. */
  async function registered(runtime: string, mode: string, limit: () => unknown): Promise<void> {
    jest.resetModules();
    jest.doMock('@/lib/request-time-limit', () => ({ limitRequestTime: limit }));
    jest.replaceProperty(process, 'env', { ...process.env, NEXT_RUNTIME: runtime, NODE_ENV: mode } as NodeJS.ProcessEnv);
    const { register } = await import('@/instrumentation');
    await register();
  }
  afterEach(() => jest.dontMock('@/lib/request-time-limit'));

  it('puts the limit in place on the built site', async () => {
    const limit = jest.fn();
    await registered('nodejs', 'production', limit);
    expect(limit.mock.calls).toEqual([[]]); // the 30 s
  });

  it.each([
    ['in next dev, whose page refresh would not work', 'nodejs', 'development'],
    ['at the edge, where there is no HTTP server of Node\'s', 'edge', 'production'],
  ])('not %s', async (_where, runtime, mode) => {
    const limit = jest.fn();
    await registered(runtime, mode, limit);
    expect(limit).not.toHaveBeenCalled();
  });

  it('a limit that cannot be put in place does not keep the site from starting: one line in the log', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    await registered('nodejs', 'production', () => {
      throw new Error('no such channel');
    });
    expect(log.mock.calls).toEqual([['[request-time-limit] off:', 'no such channel']]);
  });
});
