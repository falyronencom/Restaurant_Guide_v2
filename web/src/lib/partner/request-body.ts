import 'server-only';

import { COOKIE_ACCESS, COOKIE_REFRESH } from '@/lib/auth/session';

/*
 * What a Route Handler checks of a request before it reads the body, and how
 * it reads it: a session cookie is there, the body is no longer than the
 * route's bound, all of it is here within BODY_DEADLINE_MS. The partner's
 * card and menu line (Phase 4.5 of part 1 of «Кабинет партнёра на сайте»,
 * P2 3; part Б, finding 4), the visitor's account (part Б's findings 1 and 3,
 * 10.12.2026); of the address assist and the error reports (api/geocode,
 * api/client-error, 11.12.2026) — the reading alone, guests are answered
 * there too. Until then a body was read whole before anything told the
 * handler that a session was there at all — outside a browser Origin is
 * whatever the caller writes, and the one instance of the site could be made
 * to buffer bodies without bound, each for as long as Node waits for a
 * request.
 *
 * Of the refusals only the late one closes the connection: its sender is slow
 * for certain, and would hold it until the site lets go of it
 * (lib/request-time-limit.ts). The others leave it open: the form of a
 * partner whose session ran out may still be on its way, and a connection
 * closed under it may take the answer along.
 */

/**
 * The bound of the card form's body — the save (PUT) and the create (part Б of
 * «Кабинет партнёра на сайте», finding 4 of part 1: both routes read the body
 * whole before anything said a session was there, and without a bound). The
 * largest body the real form can build (measured 11.12.2026 by the form's own
 * serializers and the client's JSON.stringify — partner-form-body-bound.test.ts):
 * every media slot taken — in a save by a new file in place of the one the
 * server holds, so that the links of both go (V5) — every text at the length
 * the server takes, written in the costliest characters JSON makes, each link
 * 512 bytes — 53 052 bytes for a create, 75 668 for a save; with the texts in
 * Russian at the same lengths and links as an upload gives them (≈ 155 bytes)
 * — 17 675 and 24 481. Room ×3.4 over the costliest: 256 KB. The API takes up
 * to 10 MB (backend errorHandler.js BODY_LIMIT_MB).
 */
export const MAX_CARD_FORM_BODY_BYTES = 256 * 1024;

/**
 * The bound of the visitor's account calls (api/account): one short field
 * each, the longest a name. 50 letters (backend utils/userName.js
 * NAME_MAX_LENGTH) in the costliest JSON — every letter decomposed into four
 * escaped characters, 24 bytes — are 1 211 bytes (account-body-guard.test.ts).
 */
export const MAX_ACCOUNT_BODY_BYTES = 4 * 1024;

/**
 * How long the whole of a body may take to arrive. The largest body the card
 * form really sends (≈ 24 KB) needs 13 kbit/s for it; before, a slow sender
 * was waited for until Node gave up on the request (300 s and up).
 */
export const BODY_DEADLINE_MS = 15_000;

function refuse(code: string, status: number, headers?: Record<string, string>): Response {
  return Response.json({ ok: false, code }, { status, headers });
}

/** The request carries a session cookie the API could take (the access token, or the refresh one). */
function hasSessionCookie(request: Request): boolean {
  const header = request.headers.get('cookie');
  if (!header) return false;
  return header.split(';').some((part) => {
    const eq = part.indexOf('=');
    if (eq < 0) return false;
    const name = part.slice(0, eq).trim();
    return (name === COOKIE_ACCESS || name === COOKIE_REFRESH) && part.slice(eq + 1).trim() !== '';
  });
}

/**
 * Returns a 401 Response when the request carries no session cookie, else
 * null (pass): the API would refuse it anyway (session.ts authedFetch —
 * NO_SESSION, the same code). Apply after assertSameOrigin, before reading
 * the body.
 */
export function refuseWithoutSession(request: Request): Response | null {
  return hasSessionCookie(request) ? null : refuse('NO_SESSION', 401);
}

/**
 * The pieces of a body put together, or the 413 once they pass `maxBytes`;
 * once it `isOver`, no more of them are taken — null. One buffer takes them
 * as they come, with room for as much again: kept as pieces, a body sent in
 * single bytes took 130 to 190 times its size (measured on `next start`,
 * 11.12.2026).
 */
async function gather(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  isOver: () => boolean,
): Promise<string | Response | null> {
  let body = new Uint8Array(0);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (isOver()) return null;
    const end = size + value.byteLength;
    if (end > maxBytes) return refuse('PAYLOAD_TOO_LARGE', 413);
    if (end > body.byteLength) {
      const roomier = new Uint8Array(Math.min(2 * end, maxBytes));
      roomier.set(body);
      body = roomier;
    }
    body.set(value, size);
    size = end;
  }
  return new TextDecoder().decode(body.subarray(0, size));
}

/**
 * The body as text — or the refusal to answer with: 413 when it is longer
 * than `maxBytes`, by its Content-Length or as it streams (whatever length
 * it names, it is read no further than the bound); 400 when it is not all
 * here by the deadline. The late one has the code of a connection that failed
 * (NETWORK), which the islands have words for; not the status 408, on which a
 * browser sends the request again by itself. Throws when the body breaks off.
 */
export async function readBodyText(request: Request, maxBytes: number): Promise<string | Response> {
  if (Number(request.headers.get('content-length')) > maxBytes) return refuse('PAYLOAD_TOO_LARGE', 413);
  const stream = request.body;
  if (!stream) {
    const text = await request.text();
    return new TextEncoder().encode(text).byteLength > maxBytes ? refuse('PAYLOAD_TOO_LARGE', 413) : text;
  }
  // At the deadline nothing is asked of the stream, it is only waited for no
  // longer. A cancel waits for its source, and a silent sender's answers only
  // when the connection is gone; and an error thrown in a timer is caught by
  // no one, with one process serving the whole site.
  let over = false;
  const deadline = performance.now() + BODY_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, BODY_DEADLINE_MS, null);
  });
  try {
    // By the clock as well: pieces that are there at once, with not a byte in
    // them, would go on for ever and leave the timer no turn.
    const isOver = () => over || performance.now() >= deadline;
    const read = await Promise.race([gather(stream.getReader(), maxBytes, isOver), late]);
    return read ?? refuse('NETWORK', 400, { Connection: 'close' });
  } finally {
    over = true;
    clearTimeout(timer);
  }
}
