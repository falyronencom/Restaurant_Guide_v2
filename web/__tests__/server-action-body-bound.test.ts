/**
 * @jest-environment node
 */
/*
 * What the pages send to Server Actions fits the bound of next.config.ts
 * (experimental.serverActions.bodySizeLimit) with room: past it Next does not
 * take the call, and the person is left with a form that does not work.
 *
 * Each action is measured at the most its page sends it, as the browser sends
 * it (React's encodeReply): the arguments in JSON, or — a form — the fields
 * and the answer to the last try as multipart parts. The texts are at the
 * lengths the forms and the server take, in the characters that come out
 * longest on the wire. A new action fails here until it is measured too.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import nextConfig from '../next.config';

const SETTING = nextConfig.experimental?.serverActions?.bodySizeLimit;
const [, size, unit] = /^(\d+)(kb|mb)$/.exec(String(SETTING)) ?? [];
/** The bound of the site, in bytes. */
const BOUND = Number(size) * (unit === 'mb' ? 1024 * 1024 : 1024);
/** How many times over the largest of the forms fits. */
const ROOM = 4;
/** The hearts of as many cards on one page; the catalogue is far from it. */
const CARDS = 1_500;

const ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const SLUG = 's'.repeat(150); // the API's longest (utils/slugGenerator.js)
const CARD = `/${'c'.repeat(50)}/${'k'.repeat(50)}/${SLUG}`;
const PAGE = `/${'p'.repeat(2_000)}`;
/** Six bytes a character in JSON. */
const costly = (length: number) => String.fromCharCode(1).repeat(length);
const EMAIL = 'e'.repeat(254);
const PASSWORD = '字'.repeat(1_000); // far longer than anyone's

const json = async (...args: unknown[]) => new TextEncoder().encode(JSON.stringify(args)).byteLength;

/** A form's last try refused, with everything a refusal carries back. */
const REFUSED = {
  ok: false,
  code: 'VALIDATION_ERROR',
  message: 'я'.repeat(200),
  fieldErrors: { name: 'я'.repeat(200), email: 'я'.repeat(200), password: 'я'.repeat(200) },
  values: { name: costly(50), email: costly(254) },
};

/** The parts are those a browser was seen to send (11.12.2026): the answer to the last try goes twice. */
async function form(fields: Record<string, string>): Promise<number> {
  const parts = new FormData();
  parts.append('_1_$ACTION_REF_2', '');
  parts.append('_1_$ACTION_2:0', JSON.stringify({ id: 'a'.repeat(42), bound: '$@1' }));
  parts.append('_1_$ACTION_2:1', JSON.stringify([REFUSED]));
  parts.append('_1_$ACTION_KEY', 'k'.repeat(33));
  for (const [name, value] of Object.entries(fields)) parts.append(`_1_${name}`, value);
  parts.append('0', JSON.stringify([REFUSED, '$K1']));
  return (await new Response(parts).arrayBuffer()).byteLength;
}

const FORMS: Record<string, () => Promise<number>> = {
  // lib/auth/actions.ts
  prepareLogin: () => json(),
  establishGoogleSession: () => json('t'.repeat(4_096)), // a Google id_token is 1–2 KB
  getSessionSummary: () => json(),
  logoutAction: () => json(),
  startYandexLogin: () => form({ returnTo: PAGE }),
  registerAction: () => form({ returnTo: PAGE, name: '字'.repeat(50), email: EMAIL, password: PASSWORD }),
  loginAction: () => form({ returnTo: PAGE, email: EMAIL, password: PASSWORD }),
  forgotPasswordAction: () => form({ email: EMAIL }),
  resetPasswordAction: () => form({ token: 't'.repeat(256), password: PASSWORD }),
  verifyEmailCodeAction: () => form({ code: '000000' }),
  resendVerificationCodeAction: () => form({}),
  // lib/favorites/actions.ts, getFavoritesForIds aside
  addFavoriteAction: () => json(ID),
  removeFavoriteAction: () => json(ID),
  // lib/menu/actions.ts
  reloadMenuAction: () => json({ slug: SLUG, detailPath: CARD }),
  // lib/reviews/actions.ts
  createReviewAction: () => json({ establishmentId: ID, rating: 5, content: costly(1_000), detailPath: CARD }),
  updateReviewAction: () => json({ reviewId: ID, rating: 5, content: costly(1_000), detailPath: CARD }),
  deleteReviewAction: () => json({ reviewId: ID, detailPath: CARD }),
  reloadReviewsAction: () => json({ slug: SLUG, detailPath: CARD }),
};

it('the bound is 64 KB', () => {
  expect(SETTING).toBe('64kb');
});

it('every action of the site is measured', () => {
  const src = resolve(__dirname, '..', 'src');
  const actions = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => readFileSync(join(src, file), 'utf8'))
    .filter((text) => /^\s*['"]use server['"]/.test(text))
    .flatMap((text) => [...text.matchAll(/^export (?:async function|const) (\w+)/gm)].map(([, name]) => name));
  expect(actions.sort()).toEqual([...Object.keys(FORMS), 'getFavoritesForIds'].sort());
});

it.each(Object.keys(FORMS))('%s: the most its page sends fits four times over', async (action) => {
  expect((await FORMS[action]()) * ROOM).toBeLessThanOrEqual(BOUND);
});

it('getFavoritesForIds: the hearts of 1 500 cards at once fit', async () => {
  expect(await json(Array(CARDS).fill(ID))).toBeLessThanOrEqual(BOUND);
});
