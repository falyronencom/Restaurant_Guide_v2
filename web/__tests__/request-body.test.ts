/**
 * @jest-environment node
 */
/*
 * The deadline of a body (lib/partner/request-body readBodyText, finding 3 of
 * part Б of «Кабинет партнёра на сайте», 10.12.2026): all of it within 15 s.
 * And what a read leaves behind, whichever way it ends: no timer, nothing
 * waited for, no rejection of its own — one process serves the whole site. A
 * rejection nobody handles, or an error thrown outside any promise, fails the
 * test it happens in (jest-circus listens for both).
 */
import { readBodyText } from '@/lib/partner/request-body';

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

/** What has come of a read by now; `undefined` — it is still under way. */
function outcomeOf(read: Promise<string | Response>): { now: () => string | Response | Error | undefined } {
  let seen: string | Response | Error | undefined;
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

async function expectLate(outcome: string | Response | Error | undefined): Promise<void> {
  expect(outcome).toBeInstanceOf(Response);
  const res = outcome as Response;
  // Not 408: on that one a browser sends the request again by itself.
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ ok: false, code: 'NETWORK' });
  expect(res.headers.get('connection')).toBe('close');
}

/** The event loop's own turns, the clock standing still — what is left unhandled shows itself. */
async function turns(): Promise<void> {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask', 'nextTick'] });
});

afterEach(() => {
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

  // A silent sender's stream answers a cancel only when the connection goes —
  // or fails it. Whoever stops reading must not wait for that, nor leave the
  // failure to nobody.
  it.each<[string, () => Promise<void>]>([
    ['never answers', () => new Promise<void>(() => {})],
    ['fails', () => Promise.reject(new Error('the connection is gone'))],
  ])('a stream whose cancel %s holds no one up, late or too long', async (_how, cancel) => {
    const late = outcomeOf(readBodyText(requestOf({ ...silent(['{"na']), cancel }), BOUND));
    await jest.advanceTimersByTimeAsync(15_000);
    await expectLate(late.now());

    const tooLong = outcomeOf(readBodyText(requestOf({ ...silent(['x'.repeat(BOUND + 1)]), cancel }), BOUND));
    await turns();
    expect(tooLong.now()).toBeInstanceOf(Response);
    expect((tooLong.now() as Response).status).toBe(413);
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

  it('nor does one that ends after it, built the way Node 20.16 and up builds a request\'s body', async () => {
    // undici 6, core/util ReadableStreamFrom: a byte stream, closed in a
    // microtask of its own — on a stream cancelled meanwhile that throws
    // outside any promise.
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
