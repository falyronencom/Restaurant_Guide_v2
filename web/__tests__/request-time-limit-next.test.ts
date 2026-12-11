/**
 * @jest-environment node
 */
/*
 * The limit on how long a request may take to arrive (lib/request-time-limit.ts)
 * works on a site built and started as ours is: `next build`, `next start` of
 * a site of a few addresses with our instrumentation.ts and the limit cut to
 * LIMIT.
 *
 * Nothing else tells that a new Next no longer calls register() as the site
 * starts, no longer takes requests with Node's HTTP server or takes them in
 * another process — or that a new Node no longer tells of a request it begins.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';

const LIMIT = 1_000;
/** Long past the limit. */
const LONG = 3 * LIMIT;
/** How long a connection that must be closed is waited for. */
const PATIENCE = 15_000;

const WEB = resolve(__dirname, '..');
const NEXT = join(WEB, 'node_modules', 'next', 'dist', 'bin', 'next');
/** In .next: neither git, nor the linter, nor jest looks there. */
const SITE = join(WEB, '.next', 'request-time-limit-test');

const ours = (file: string) => readFileSync(join(WEB, 'src', file), 'utf8');

function limitCut(): string {
  const whole = ours('lib/request-time-limit.ts');
  const cut = whole.replace('REQUEST_TIME_LIMIT_MS = 30_000', `REQUEST_TIME_LIMIT_MS = ${LIMIT}`);
  if (cut === whole) throw new Error('The limit is no longer where this test cuts it.');
  return cut;
}

const reads = `export async function POST(request) {
  return new Response('took ' + (await request.arrayBuffer()).byteLength);
}`;

const FILES: Record<string, string> = {
  'src/instrumentation.ts': ours('instrumentation.ts'),
  'src/lib/request-time-limit.ts': limitCut(),
  'src/app/layout.js': 'export default function Layout({ children }) { return <html><body>{children}</body></html>; }',
  'src/app/page.js': 'export default function Page() { return <p>the page</p>; }',
  'src/app/api/form/route.js': reads,
  // As lib/partner/media-proxy.ts: a guest is refused, the rest is for the API to take or refuse.
  'src/app/api/partner/media/route.js': `export async function POST(request) {
  const authorization = request.headers.get('authorization');
  if (!authorization) return new Response('no one', { status: 401 });
  const api = await fetch(process.env.API_URL, { method: 'POST', headers: { authorization }, body: request.body, duplex: 'half' });
  return new Response(await api.text(), { status: api.status });
}`,
  'src/app/api/late/route.js': `export async function POST(request) {
  await request.text();
  return new Response(new ReadableStream({
    async start(answer) {
      answer.enqueue(new TextEncoder().encode('the first half, '));
      await new Promise((later) => setTimeout(later, ${LONG}));
      answer.enqueue(new TextEncoder().encode('the end'));
      answer.close();
    },
  }));
}`,
  'package.json': '{ "private": true }', // .next has one that would make all of this CommonJS
  'next.config.js': 'module.exports = { experimental: { cpus: 1 }, typescript: { ignoreBuildErrors: true } };',
};

const env = { ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' } as NodeJS.ProcessEnv;
delete env.JEST_WORKER_ID;
delete env.NODE_OPTIONS;

/** `next …` in a process of its own; `out()` — what it has printed. */
function next(...args: string[]): { process: ChildProcess; out: () => string } {
  const child = spawn(process.execPath, [NEXT, ...args], { cwd: WEB, env });
  let printed = '';
  child.stdout.on('data', (data) => { printed += data; });
  child.stderr.on('data', (data) => { printed += data; });
  return { process: child, out: () => printed };
}

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The API of the site: takes an upload whole, or refuses it by its head alone. */
const api = createServer((req, res) => {
  if (req.headers.authorization === 'refused') {
    res.writeHead(403).end('not you');
    return;
  }
  let size = 0;
  req.on('data', (data) => { size += data.length; });
  req.on('end', () => res.end(`took ${size}`));
});

let site: ChildProcess | undefined;
let port = 0;

beforeAll(async () => {
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  env.API_URL = `http://127.0.0.1:${(api.address() as AddressInfo).port}/`;
  rmSync(SITE, { recursive: true, force: true });
  for (const [file, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(SITE, file)), { recursive: true });
    writeFileSync(join(SITE, file), text);
  }
  const build = next('build', SITE);
  const [code] = await once(build.process, 'close');
  if (code !== 0) throw new Error(`next build: ${code}\n${build.out()}`);

  const start = next('start', '-H', '127.0.0.1', '-p', '0', SITE);
  site = start.process;
  for (let i = 0; port === 0 && site.exitCode === null && i < 600; i += 1) {
    await pause(50);
    const [, found] = /http:\/\/127\.0\.0\.1:(\d+)/.exec(start.out()) ?? [];
    // The address is printed before the site is ready; it answers once it is.
    if (found && (await fetch(`http://127.0.0.1:${found}/`).then((res) => res.ok, () => false))) port = Number(found);
  }
  if (port === 0) throw new Error(`next start:\n${start.out()}`);
}, 240_000);

afterAll(async () => {
  if (site && site.exitCode === null) {
    const gone = once(site, 'exit');
    site.kill('SIGKILL');
    await gone;
  }
  api.closeAllConnections();
  api.close();
  rmSync(SITE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}, 30_000);

/** Sends `pieces`, each `gap` ms after the one before; what came, and when the connection was closed (ms from the first). */
async function send(gap: number, ...pieces: string[]): Promise<{ answer: string; closedAfter: number | undefined }> {
  const socket = connect(port, '127.0.0.1');
  const began = performance.now();
  let answer = '';
  let closedAfter: number | undefined;
  socket.on('data', (data) => { answer += data.toString('latin1'); });
  socket.on('error', () => {}); // 'close' follows
  socket.on('close', () => { closedAfter = performance.now() - began; });
  for (const [i, piece] of pieces.entries()) {
    if (i > 0) await pause(gap);
    if (closedAfter === undefined) socket.write(piece);
  }
  while (closedAfter === undefined && performance.now() - began < PATIENCE) await pause(20);
  socket.destroy();
  return { answer, closedAfter };
}

const request = (method: string, path: string, ...headers: string[]) =>
  [`${method} ${path} HTTP/1.1`, 'Host: localhost', ...headers, '', ''].join('\r\n');

it('a request that is not all here by the limit is let go; all else is as it would be', async () => {
  const [halfway, upload, late, another] = await Promise.all([
    send(LONG, `${request('POST', '/api/form', 'Content-Length: 8')}half`, 'half'),
    send(LONG, `${request('POST', '/api/partner/media', 'Authorization: taken', 'Content-Length: 8', 'Connection: close')}half`, 'half'),
    send(LONG, `${request('POST', '/api/late', 'Content-Length: 4', 'Connection: close')}body`),
    send(LONG, request('GET', '/no/such/page', 'Connection: Upgrade', 'Upgrade: websocket')),
  ]);
  expect(halfway.closedAfter).toBeGreaterThanOrEqual(LIMIT - 20);
  expect(halfway.answer).toBe('');
  expect(upload.answer).toContain('took 8');
  expect(late.answer).toContain('the first half, ');
  expect(late.answer).toContain('the end');
  expect(another).toEqual({ answer: '', closedAfter: expect.any(Number) });
}, 40_000);

it('an upload the site has refused is let go as any other request', async () => {
  // A byte at a time: an idle connection would be closed by Node itself.
  const bytes = Array<string>(LONG / 250).fill('x');
  const refused = await Promise.all([
    send(250, `${request('POST', '/api/partner/media', 'Content-Length: 1000')}x`, ...bytes),
    send(250, `${request('POST', '/api/partner/media', 'Authorization: refused', 'Content-Length: 1000')}x`, ...bytes),
  ]);
  expect(refused.map(({ answer }) => answer.slice(0, 12))).toEqual(['HTTP/1.1 401', 'HTTP/1.1 403']);
  for (const { closedAfter } of refused) {
    expect(closedAfter).toBeGreaterThanOrEqual(LIMIT - 20);
    expect(closedAfter).toBeLessThan(2 * LONG);
  }
}, 40_000);
