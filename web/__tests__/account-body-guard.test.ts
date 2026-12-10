/**
 * @jest-environment node
 */
/*
 * The visitor's account calls that read a body — the favorites list, the
 * profile update, the deletion — before and as they read it (findings 1 and 3
 * of part Б of «Кабинет партнёра на сайте», 10.12.2026): a session cookie
 * first, no more than 4 KB, no longer than 15 s. The helper is
 * lib/partner/request-body.ts (its deadline — request-body.test.ts); here it
 * is each route that must use it. Real Requests over real streams; the
 * operations are mocked, NextResponse.json is stubbed (it does not load here).
 */
jest.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number; headers?: Record<string, string> }) => ({
      status: init?.status ?? 200,
      headers: new Headers(init?.headers),
      json: async () => body,
    }),
  },
}));
jest.mock('@/lib/account/operations', () => ({
  loadFavorites: jest.fn(),
  updateProfile: jest.fn(),
  deleteAccount: jest.fn(),
}));

import { POST as deletePost } from '@/app/api/account/delete/route';
import { POST as favoritesListPost } from '@/app/api/account/favorites/list/route';
import { POST as profileUpdatePost } from '@/app/api/account/profile/update/route';
import { deleteAccount, loadFavorites, updateProfile } from '@/lib/account/operations';

const SAME = { origin: 'http://localhost:3000', host: 'localhost:3000' };
const SIGNED = { ...SAME, cookie: 'rg_at=access-token; rg_rt=refresh-token' };
const BOUND = 4 * 1024;

type Case = {
  route: string;
  post: (request: Request) => Promise<Response>;
  operation: jest.Mock;
  /** What the route takes, and what it hands to the operation. */
  body: unknown;
  given: unknown;
};

const ROUTES: Case[] = [
  {
    route: 'favorites list',
    post: favoritesListPost,
    operation: loadFavorites as jest.Mock,
    body: { page: 3 },
    given: 3,
  },
  {
    route: 'profile update',
    post: profileUpdatePost,
    operation: updateProfile as jest.Mock,
    body: { name: 'Анна' },
    given: 'Анна',
  },
  {
    route: 'account deletion',
    post: deletePost,
    operation: deleteAccount as jest.Mock,
    body: { confirmation: 'УДАЛИТЬ' },
    given: 'УДАЛИТЬ',
  },
];

const utf8 = (text: string) => new TextEncoder().encode(text);

/** `body` as JSON of exactly `size` bytes: spaces after it are still JSON. */
function jsonOf(body: unknown, size?: number): string {
  const json = JSON.stringify(body);
  return size === undefined ? json : json + ' '.repeat(size - utf8(json).byteLength);
}

/**
 * A request whose body comes piece by piece, its length not named; `taken()`
 * — how many pieces were taken off it. After the pieces it ends, falls silent
 * or breaks off.
 */
function streamed(
  headers: Record<string, string>,
  pieces: string[],
  then: 'end' | 'silence' | 'break' = 'end',
): { request: Request; taken: () => number } {
  let taken = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (taken < pieces.length) {
          controller.enqueue(utf8(pieces[taken]));
          taken += 1;
          return undefined;
        }
        if (then === 'silence') return new Promise<void>(() => {});
        if (then === 'break') controller.error(new Error('the connection is gone'));
        else controller.close();
        return undefined;
      },
    },
    { highWaterMark: 0 },
  );
  const init = { method: 'POST', headers, body, duplex: 'half' };
  return { request: new Request('http://localhost:3000/api/account', init as RequestInit), taken: () => taken };
}

beforeEach(() => {
  for (const { operation } of ROUTES) {
    operation.mockReset();
    operation.mockResolvedValue({ ok: true });
  }
});

afterEach(() => jest.useRealTimers());

describe.each(ROUTES)('$route — before and as its body is read', ({ post, operation, body, given }) => {
  it.each([
    ['no cookie at all', undefined],
    ['others', 'other=1; rg_user=%7B%22id%22%3A%22u1%22%7D'],
    ['its name within another\'s', 'xrg_at=token; rg_rtx=token'],
    ['a name without a value', 'rg_at; rg_rt; rg_at1'],
    ['an empty one', 'rg_at=; rg_rt='],
    ['one of spaces', 'rg_at= ; rg_rt= '],
  ])('without a session cookie — %s: 401 NO_SESSION, nothing of the body taken, nothing sent', async (_which, cookie) => {
    const { request, taken } = streamed(cookie ? { ...SAME, cookie } : SAME, [jsonOf(body)]);
    const res = await post(request);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, code: 'NO_SESSION' });
    expect(res.headers.get('connection')).toBeNull(); // the body may still be on its way: not closed under it
    expect(taken()).toBe(0);
    expect(operation).not.toHaveBeenCalled();
  });

  it.each([
    ['the access one alone', 'rg_at=access-token'],
    ['the refresh one alone', 'rg_rt=refresh-token'],
    ['the access one after another', 'rg_user=%7B%22id%22%3A%22u1%22%7D; rg_at=access-token'],
    ['the refresh one between others', 'rg_user=%7B%22id%22%3A%22u1%22%7D; rg_rt=refresh-token; other=1'],
  ])('with a session cookie — %s: the body is read and its field handed on', async (_which, cookie) => {
    await post(streamed({ ...SAME, cookie }, [jsonOf(body)]).request);
    expect(operation.mock.calls).toEqual([[given]]);
  });

  it('4 KB exactly is read; one byte more — 413, nothing sent', async () => {
    await post(streamed(SIGNED, [jsonOf(body, BOUND)]).request);
    expect(operation.mock.calls).toEqual([[given]]);

    operation.mockClear();
    const res = await post(streamed(SIGNED, [jsonOf(body, BOUND + 1)]).request);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(res.headers.get('connection')).toBeNull();
    expect(operation).not.toHaveBeenCalled();
  });

  it('a length over 4 KB in its header: 413, nothing of the body taken', async () => {
    const { request, taken } = streamed({ ...SIGNED, 'content-length': String(BOUND + 1) }, [jsonOf(body)]);
    const res = await post(request);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(res.headers.get('connection')).toBeNull();
    expect(taken()).toBe(0);
    expect(operation).not.toHaveBeenCalled();
  });

  it('a length short of the body in its header: the bound is still counted on what comes', async () => {
    const res = await post(streamed({ ...SIGNED, 'content-length': '10' }, [jsonOf(body, BOUND + 1)]).request);
    expect(res.status).toBe(413);
    expect(operation).not.toHaveBeenCalled();
  });

  it('a body that goes on and on is read no further than 4 KB', async () => {
    const pieces = Array.from({ length: 64 }, () => ' '.repeat(1024));
    const { request, taken } = streamed(SIGNED, pieces);
    const res = await post(request);
    expect(res.status).toBe(413);
    expect(taken()).toBe(5); // 4 KB, and the piece that passed it
    expect(operation).not.toHaveBeenCalled();
  });

  it('a sender that falls silent: refused at 15 s as a failed connection, nothing sent', async () => {
    jest.useFakeTimers();
    const { request } = streamed(SIGNED, [jsonOf(body).slice(0, 4)], 'silence');
    const answers: Response[] = [];
    const statuses = () => answers.map((res) => res.status);
    void post(request).then((res) => answers.push(res));
    await jest.advanceTimersByTimeAsync(14_000);
    expect(statuses()).toEqual([]);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(statuses()).toEqual([400]);
    expect(await answers[0].json()).toEqual({ ok: false, code: 'NETWORK' });
    expect(answers[0].headers.get('connection')).toBe('close');
    expect(operation).not.toHaveBeenCalled();
  });
});

describe('what an ordinary request gets is as it was', () => {
  it.each(['end', 'break'] as const)('favorites without a whole body (%s): the first page', async (then) => {
    await favoritesListPost(streamed(SIGNED, ['{"page":'], then).request);
    expect((loadFavorites as jest.Mock).mock.calls).toEqual([[1]]);
  });

  it.each(['end', 'break'] as const)('a profile update without a whole body (%s): 400 BAD_REQUEST, nothing sent', async (then) => {
    const res = await profileUpdatePost(streamed(SIGNED, ['{"name":"А'], then).request);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, code: 'BAD_REQUEST' });
    expect(res.headers.get('connection')).toBeNull();
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it.each(['end', 'break'] as const)('a deletion without a whole body (%s): 400 CONFIRMATION_REQUIRED, nothing sent', async (then) => {
    const res = await deletePost(streamed(SIGNED, ['{"confirmation":"УДАЛИТЬ"'], then).request);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, code: 'CONFIRMATION_REQUIRED' });
    expect(res.headers.get('connection')).toBeNull();
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it('a name of as many letters as the server takes, in the costliest JSON, is read', async () => {
    // 50 letters (backend utils/userName.js NAME_MAX_LENGTH, counted after
    // NFC): «ᾂ» is one letter, four characters decomposed, each six bytes
    // escaped.
    const name = 'ᾂ'.repeat(50).normalize('NFD');
    expect([...name.normalize('NFC')]).toHaveLength(50);
    const escaped = [...name].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    const json = `{"name":"${escaped}"}`;
    expect(utf8(json).byteLength).toBe(1211);
    await profileUpdatePost(streamed(SIGNED, [json]).request);
    expect((updateProfile as jest.Mock).mock.calls).toEqual([[name]]);
  });
});
