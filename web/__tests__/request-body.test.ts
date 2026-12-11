/**
 * @jest-environment node
 */
/*
 * How a body is read (lib/partner/request-body, findings 1 and 3 of part Б of
 * «Кабинет партнёра на сайте», 10.12.2026): all of it within 15 s, no further
 * than its bound, in no more memory than the bound calls for. And what a read
 * leaves behind, whichever way it ends: no timer, nothing waited for, no
 * rejection of its own — one process serves the whole site. A rejection
 * nobody handles, or an error thrown outside any promise, fails the test it
 * happens in (jest-circus listens for both).
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { readBodyText, refuseWithoutSession } from '@/lib/partner/request-body';

const BOUND = 1024;

const utf8 = (text: string) => new TextEncoder().encode(text);

type Source = UnderlyingDefaultSource<Uint8Array>;
type Controller = ReadableStreamDefaultController<Uint8Array>;

/** A POST whose body is read from `source`; nothing is taken ahead of the reader. */
function requestOf(source: Source, headers: Record<string, string> = {}): Request {
  const body = new ReadableStream<Uint8Array>(source, { highWaterMark: 0 });
  return new Request('http://localhost:3000/api', { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
}

/** Gives `pieces` one by one, then does `then`. */
function source(pieces: string[], then: (controller: Controller) => void | Promise<void>): Source {
  let given = 0;
  return {
    pull(controller) {
      if (given >= pieces.length) return then(controller);
      controller.enqueue(utf8(pieces[given]));
      given += 1;
      return undefined;
    },
  };
}

const ending = (pieces: string[]) => source(pieces, (controller) => controller.close());
const breaking = (pieces: string[]) => source(pieces, (controller) => controller.error(new Error('the connection is gone')));
const silent = (pieces: string[]) => source(pieces, () => new Promise<void>(() => {}));

type Outcome = string | Response | Error | undefined;

/** What has come of a read by now; `undefined` — it is still under way. */
function outcomeOf(read: Promise<string | Response>): { now: () => Outcome } {
  let seen: Outcome;
  read.then(
    (value) => {
      seen = value;
    },
    (error: Error) => {
      seen = error;
    },
  );
  return { now: () => seen };
}

async function expectRefusal(outcome: Outcome, status: number, code: string, connection: string | null): Promise<void> {
  expect(outcome).toBeInstanceOf(Response);
  const res = outcome as Response;
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ ok: false, code });
  expect(res.headers.get('connection')).toBe(connection);
}

/** Refused at the deadline. Not 408: on that one a browser sends the request again by itself. */
const expectLate = (outcome: Outcome) => expectRefusal(outcome, 400, 'NETWORK', 'close');

/** The event loop's own turns, the clock standing still — what is left unhandled shows itself. */
async function turns(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('the deadline', () => {
  it('a sender that falls silent is refused at 15 s, not before', async () => {
    const read = outcomeOf(readBodyText(requestOf(silent(['{"na'])), BOUND));
    await jest.advanceTimersByTimeAsync(14_900);
    expect(read.now()).toBeUndefined();
    await jest.advanceTimersByTimeAsync(100);
    await expectLate(read.now());
  });

  it('a byte a second does not put it off: 15 s are for the whole body, and then it is read no more', async () => {
    let given = 0;
    const drip: Source = {
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        given += 1;
        controller.enqueue(utf8('a'));
      },
    };
    const read = outcomeOf(readBodyText(requestOf(drip), BOUND));
    await jest.advanceTimersByTimeAsync(15_000);
    await expectLate(read.now());
    await jest.advanceTimersByTimeAsync(60_000);
    expect(given).toBeLessThanOrEqual(16); // the one under way at the deadline is the last
  });

  it('pieces with not a byte in them do not put it off, though they leave the timer no turn', async () => {
    let given = 0;
    const empty: Source = {
      pull(controller) {
        given += 1;
        if (given === 40_000) controller.close(); // they would go on for ever
        else controller.enqueue(new Uint8Array(0));
      },
    };
    jest.spyOn(performance, 'now').mockImplementation(() => given); // a millisecond each
    await expectLate(await readBodyText(requestOf(empty), BOUND));
    expect(given).toBeLessThanOrEqual(15_001);
  });

  it('a slow body that makes it is read whole, a letter cut between two pieces too', async () => {
    const whole = utf8('{"name":"Анна"}');
    const pieces = [whole.slice(0, 10), whole.slice(10)]; // «А» is bytes 9 and 10
    const slow: Source = {
      async pull(controller) {
        const piece = pieces.shift();
        if (!piece) {
          controller.close();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 7_000));
        controller.enqueue(piece);
      },
    };
    const read = outcomeOf(readBodyText(requestOf(slow), BOUND));
    await jest.advanceTimersByTimeAsync(14_000);
    expect(read.now()).toBe('{"name":"Анна"}');
  });
});

describe('the bound', () => {
  it.each<[string, Record<string, string>]>([
    ['no length', {}],
    ['one short of it', { 'content-length': '10' }],
    ['the bound itself', { 'content-length': String(BOUND) }],
  ])('is counted on what comes, whatever length the request names — %s', async (_named, headers) => {
    const fits = await readBodyText(requestOf(ending(['x'.repeat(1000), 'x'.repeat(24)]), headers), BOUND);
    expect(fits).toBe('x'.repeat(BOUND));
    const over = await readBodyText(requestOf(ending(['x'.repeat(1000), 'x'.repeat(25)]), headers), BOUND);
    await expectRefusal(over, 413, 'PAYLOAD_TOO_LARGE', null);
  });

  it('holds for a request that gives its body as text only', async () => {
    const giving = (text: string) => ({ headers: new Headers(), body: null, text: async () => text }) as unknown as Request;
    expect(await readBodyText(giving('я'.repeat(BOUND / 2)), BOUND)).toHaveLength(BOUND / 2);
    await expectRefusal(await readBodyText(giving('я'.repeat(BOUND / 2 + 1)), BOUND), 413, 'PAYLOAD_TOO_LARGE', null);
  });
});

describe('the text', () => {
  it('of a body in many pieces is as it was sent', async () => {
    const pieces = Array.from({ length: 200 }, (_piece, i) => `${i},`); // 690 bytes
    expect(await readBodyText(requestOf(ending(pieces)), BOUND)).toBe(pieces.join(''));
  });

  it('of a body of nothing is empty', async () => {
    expect(await readBodyText(requestOf(ending([])), BOUND)).toBe('');
  });
});

describe('the connection', () => {
  // The late one closes it — expectLate, above and below.
  it('is left open by every refusal but the late one', async () => {
    const guest = new Request('http://localhost:3000/api', { method: 'POST' });
    await expectRefusal(refuseWithoutSession(guest) ?? undefined, 401, 'NO_SESSION', null);
    const byLength = requestOf(silent([]), { 'content-length': String(BOUND + 1) });
    await expectRefusal(await readBodyText(byLength, BOUND), 413, 'PAYLOAD_TOO_LARGE', null);
    const asItStreams = requestOf(silent(['x'.repeat(BOUND + 1)]));
    await expectRefusal(await readBodyText(asItStreams, BOUND), 413, 'PAYLOAD_TOO_LARGE', null);
  });
});

describe('the memory a body takes', () => {
  /** What the process holds, garbage aside. */
  function held(): number {
    setFlagsFromString('--expose-gc');
    (runInNewContext('gc') as () => void)();
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
  }

  it('is of the order of the bound, however finely the body is cut', async () => {
    const bound = 256 * 1024; // the card form's
    const bytes = 100_000;
    let given = 0;
    const request = requestOf({
      pull(controller) {
        if (given === bytes) return new Promise<void>(() => {}); // the rest never comes
        given += 1;
        controller.enqueue(new Uint8Array(1));
        return undefined;
      },
    });
    const before = held();
    const read = outcomeOf(readBodyText(request, bound));
    while (given < bytes && read.now() === undefined) await turns();
    await turns();
    const taken = held() - before;
    expect([given, read.now()]).toEqual([bytes, undefined]); // all of it here, and still being read
    expect(taken).toBeLessThan(8 * bound); // 0.2 MB of these 2; kept as pieces, the same body took 21 MB
  });

  it('follows what has come, up to the bound, and is not copied over for every piece', async () => {
    const decode = jest.spyOn(TextDecoder.prototype, 'decode');
    const copy = jest.spyOn(Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array, 'set');
    const room = () => (decode.mock.lastCall?.[0] as Uint8Array).buffer.byteLength;

    await readBodyText(requestOf(ending(['x'.repeat(300), 'x'.repeat(100)])), 256 * 1024);
    expect(room()).toBeLessThanOrEqual(2 * 400);
    await readBodyText(requestOf(ending(['x'.repeat(BOUND - 1)])), BOUND);
    expect(room()).toBeLessThanOrEqual(BOUND);

    copy.mockClear();
    const pieces = Array.from({ length: 1000 }, () => 'x');
    expect(await readBodyText(requestOf(ending(pieces)), BOUND)).toBe('x'.repeat(1000));
    expect(copy.mock.calls.length).toBeLessThan(1100); // each piece once, and the whole some ten times
  });
});

describe('what a read leaves behind', () => {
  it.each<[string, Source, Record<string, string>]>([
    ['read whole', ending(['{"name":', '"Анна"}']), {}],
    ['refused as too long as it streams', silent(['x'.repeat(BOUND), 'x']), {}],
    ['refused as too long by its length', silent([]), { 'content-length': String(BOUND + 1) }],
    ['broken off', breaking(['{"na']), {}],
  ])('no timer once a body is %s', async (_how, from, headers) => {
    const read = outcomeOf(readBodyText(requestOf(from, headers), BOUND));
    await turns();
    expect(read.now()).toBeDefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a body that breaks off throws what broke it — the route answers as it always did', async () => {
    await expect(readBodyText(requestOf(breaking(['{"na'])), BOUND)).rejects.toThrow('the connection is gone');
  });

  // Whoever stops reading must not lean on the stream for it. A silent
  // sender's stream answers a cancel only when the connection goes — or fails
  // it; a reader with a read under way may throw when it is let go of; and
  // what is thrown in a timer is the end of the process.
  it.each<[string, () => Promise<void>]>([
    ['never answers', () => new Promise<void>(() => {})],
    ['fails', () => Promise.reject(new Error('the connection is gone'))],
  ])('a stream whose cancel %s holds no one up, late or too long', async (_how, cancel) => {
    const late = outcomeOf(readBodyText(requestOf({ ...silent(['{"na']), cancel }), BOUND));
    await jest.advanceTimersByTimeAsync(15_000);
    await expectLate(late.now());

    const tooLong = outcomeOf(readBodyText(requestOf({ ...silent(['x'.repeat(BOUND + 1)]), cancel }), BOUND));
    await turns();
    await expectRefusal(tooLong.now(), 413, 'PAYLOAD_TOO_LARGE', null);
  });

  it.each(['releaseLock', 'cancel'] as const)('a reader whose %s throws: the late refusal comes, and no error with it', async (stop) => {
    const reader: Pick<ReadableStreamDefaultReader, 'releaseLock' | 'cancel'> = ReadableStreamDefaultReader.prototype;
    jest.spyOn(reader, stop).mockImplementation(() => {
      throw new TypeError('the reader has a read under way');
    });
    const read = outcomeOf(readBodyText(requestOf(silent(['{"na'])), BOUND));
    await jest.advanceTimersByTimeAsync(15_000);
    await turns();
    jest.restoreAllMocks();
    await expectLate(read.now());
  });

  it('a stream that breaks off after the refusal troubles no one', async () => {
    let breakOff = () => {};
    const request = requestOf(source(['{"na'], (controller) => new Promise<void>((_resolve, reject) => {
      breakOff = () => {
        controller.error(new Error('the connection is gone'));
        reject(new Error('the connection is gone'));
      };
    })));
    const read = outcomeOf(readBodyText(request, BOUND));
    await jest.advanceTimersByTimeAsync(15_000);
    await expectLate(read.now());
    breakOff();
    await turns();
  });

  it('nor does one that ends after it, closed in a microtask of its own', async () => {
    // The shape undici 6 (Node 20.16 and up) gives a request's body, as
    // core/util ReadableStreamFrom builds it: on a stream cancelled meanwhile
    // that close throws outside any promise.
    let end = () => {};
    let given = false;
    const next = () => (given
      ? new Promise<{ done: true }>((resolve) => {
        end = () => resolve({ done: true });
      })
      : Promise.resolve({ done: false as const, value: utf8('{"na') }));
    const body = new ReadableStream({
      type: 'bytes',
      async pull(controller: ReadableByteStreamController) {
        const step = await next();
        given = true;
        if (step.done) {
          queueMicrotask(() => {
            controller.close();
            controller.byobRequest?.respond(0);
          });
        } else {
          controller.enqueue(step.value);
        }
      },
      async cancel() {},
    });
    const request = new Request('http://localhost:3000/api', { method: 'POST', body, duplex: 'half' } as RequestInit);
    const read = outcomeOf(readBodyText(request, BOUND));
    await jest.advanceTimersByTimeAsync(15_000);
    await expectLate(read.now());
    end();
    await turns();
  });
});
