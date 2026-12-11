import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/*
 * How long a request may take to arrive. One whose body is not all here in
 * REQUEST_TIME_LIMIT_MS is let go: its connection is closed, and to Next it is
 * as if the visitor had left midway. The partner's photos and menu take as
 * long as Node gives any request, 300 s — until the site answers: from then on
 * what is left of one has REQUEST_TIME_LIMIT_MS too.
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

/** What takes its time until it is answered: the addresses of proxyMediaUpload (lib/partner/media-proxy.ts). */
const UPLOADS = [
  /^\/api\/partner\/media$/,
  /^\/api\/partner\/establishments\/[^/]+\/media$/,
];

const REQUEST_BEGUN = 'http.server.request.start';
type RequestBegun = { request: IncomingMessage; response: ServerResponse; server: Server; socket: Socket };

/** By HTTP: with neither header a request has no body, and is all here already. */
function hasBody({ headers }: IncomingMessage): boolean {
  return headers['transfer-encoding'] !== undefined || Number(headers['content-length']) > 0;
}

function isUpload({ method, url = '' }: IncomingMessage): boolean {
  const path = url.split('?', 1)[0];
  return method === 'POST' && UPLOADS.some((upload) => upload.test(path));
}

/**
 * What a request let go of breaks off with, for one who reads it. By its name
 * Next keeps it out of the log, as it does an abort; where it logs aborts too
 * (a form sent before its page came alive), it takes a line, not a stack.
 */
function tooLong(): Error {
  const message = 'The request took too long to arrive.';
  return Object.assign(new Error(message), { name: 'AbortError', stack: `AbortError: ${message}` });
}

/** Puts the limit in place for the HTTP servers of this process; returns how to lift it, for the tests. */
export function limitRequestTime(limitMs: number = REQUEST_TIME_LIMIT_MS): () => void {
  const known = new WeakSet<Server>();
  /** The timer of the last request of each connection. */
  const timers = new WeakMap<Socket, NodeJS.Timeout>();
  let reported = false;

  const onRequest = (message: unknown): void => {
    try {
      const { request, response, server, socket } = message as RequestBegun;
      if (hasBody(request)) {
        const limit = (): void => {
          if (request.complete) return;
          const timer = setTimeout(() => {
            // Of this request alone: the next one on the connection begins
            // when this one is complete.
            if (request.complete) return;
            socket.destroy();
            request.destroy(tooLong());
          }, limitMs);
          timer.unref();
          // A route may close a request that is still on its way: it is over
          // once it is all here, or its connection is gone.
          request.once('close', () => {
            if (request.complete) clearTimeout(timer);
          });
          if (!timers.has(socket)) socket.once('close', () => clearTimeout(timers.get(socket)));
          timers.set(socket, timer);
        };
        if (isUpload(request)) response.once('finish', limit);
        else limit();
      }
      if (!known.has(server)) {
        known.add(server);
        // The site speaks HTTP only: a connection that asks to go on in
        // another protocol is closed.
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
