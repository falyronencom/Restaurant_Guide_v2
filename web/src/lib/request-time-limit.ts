import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';

/*
 * How long a request may take to arrive. Node gives every request 300 s, and
 * `next start` has no setting for it; only the partner's photos and menu need
 * that long. Any other request whose body is not all here in
 * REQUEST_TIME_LIMIT_MS is let go: its connection is closed, and to Next it is
 * as if the visitor had left midway.
 *
 * - Only the arrival is timed. Once a request is all here, its answer takes as
 *   long as it takes — to make, to send, to be read.
 * - Nothing is answered: on a 408 a browser sends the request again by itself.
 *   A route that limits the reading of its body answers before that, in words
 *   (lib/partner/request-body.ts — its BODY_DEADLINE_MS is shorter).
 * - ⚠ A body nobody reads is not all here. A route that left unread a body of
 *   more than a connection holds (some 64 KB), and answered later than this,
 *   would be cut short. There is none, the uploads aside.
 *
 * instrumentation.ts puts the limit in place as the site starts. It hears of
 * the requests on a diagnostics channel of Node's; should a new Node or Next
 * bring none, the site works as it does without the limit — and
 * request-time-limit.test.ts, request-time-limit-next.test.ts turn red.
 */
export const REQUEST_TIME_LIMIT_MS = 30_000;

/** Left to Node's 300 s: the addresses of proxyMediaUpload (lib/partner/media-proxy.ts). */
const UPLOADS = [
  /^\/api\/partner\/media$/,
  /^\/api\/partner\/establishments\/[^/]+\/media$/,
];

const REQUEST_BEGUN = 'http.server.request.start';
type RequestBegun = { request: IncomingMessage; server: Server; socket: Socket };

/** By HTTP: with neither header a request has no body, and is all here already. */
function hasBody({ headers }: IncomingMessage): boolean {
  return headers['transfer-encoding'] !== undefined || Number(headers['content-length']) > 0;
}

function isUpload({ method, url = '' }: IncomingMessage): boolean {
  const path = url.split('?', 1)[0];
  return method === 'POST' && UPLOADS.some((upload) => upload.test(path));
}

/** Puts the limit in place for the HTTP servers of this process; returns how to lift it, for the tests. */
export function limitRequestTime(limitMs: number = REQUEST_TIME_LIMIT_MS): () => void {
  const known = new WeakSet<Server>();
  let reported = false;

  const onRequest = (message: unknown): void => {
    try {
      const { request, server, socket } = message as RequestBegun;
      if (hasBody(request) && !isUpload(request)) {
        const timer = setTimeout(() => {
          if (!request.complete) socket.destroy();
        }, limitMs);
        timer.unref();
        request.once('close', () => clearTimeout(timer));
      }
      if (!known.has(server)) {
        known.add(server);
        // The site speaks HTTP only. A connection that asks to go on in
        // another protocol is past every limit of Node's, and `next start`
        // leaves it to a server of one's own — which the site has not.
        server.on('upgrade', (_request, connection) => {
          connection.destroy();
        });
      }
    } catch (error) {
      // Nobody's to catch, were it thrown on; and one line of it is enough.
      if (!reported) console.error('[request-time-limit] off:', error instanceof Error ? error.message : error);
      reported = true;
    }
  };

  subscribe(REQUEST_BEGUN, onRequest);
  return () => {
    unsubscribe(REQUEST_BEGUN, onRequest);
  };
}
