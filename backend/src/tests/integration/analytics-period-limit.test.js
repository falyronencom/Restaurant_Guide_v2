/* eslint-env jest */
/* eslint comma-dangle: 0 */
/**
 * The longest period of statistics, at its edge.
 *
 * Six requests take a period: two of the partner's, four of the admin panel's.
 * Each answers a period of exactly the limit and refuses one a day longer,
 * whichever way the period is named — `period=Nd`, counted back from today, or
 * `from`/`to`, both days included.
 *
 * The limit is written here as a number, not imported from the service: a test
 * that reads it from the code it checks agrees with any value.
 */

import { randomUUID } from 'crypto';
import request from 'supertest';
import app from '../../server.js';
import { clearAllData } from '../utils/database.js';
import { createUserAndGetTokens } from '../utils/auth.js';
import { createPartnerWithEstablishment } from '../utils/adminTestHelpers.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 3660 days, both ends included — and the same plus one day. */
const LONGEST = { from: '2016-01-01', to: '2026-01-07' };
const A_DAY_MORE = { from: '2016-01-01', to: '2026-01-08' };

/** The window an admin answer names: `end` is exclusive. */
const adminWindow = ({ period }) => [
  period.start.slice(0, 10),
  new Date(Date.parse(period.end) - DAY_MS).toISOString().slice(0, 10),
];

/**
 * `covered` — what the answer says it covers, to see that the longest period
 * is answered whole and not cut short: the first and the last day, or, where
 * the answer names no window, the first and the last month of its chart.
 */
const REQUESTS = [
  {
    path: '/api/v1/partner/analytics/overview',
    as: 'partner',
    covered: ({ establishments: [{ period }] }) => [period.from, period.to],
    expected: ['2016-01-01', '2026-01-07'],
  },
  {
    path: '/api/v1/partner/analytics/trends',
    as: 'partner',
    covered: ({ views_trend: points }) => [points[0].date, points[points.length - 1].date],
    expected: ['2016-01-01', '2026-01-01'],
  },
  ...['overview', 'users', 'establishments', 'reviews'].map((name) => ({
    path: `/api/v1/admin/analytics/${name}`,
    as: 'admin',
    covered: adminWindow,
    expected: ['2016-01-01', '2026-01-07'],
  })),
];

const tokens = {};
let establishmentId;

const ask = ({ path, as }, params) => request(app)
  .get(path)
  .query(path.endsWith('/trends') ? { establishment_id: establishmentId, ...params } : params)
  .set('Authorization', `Bearer ${tokens[as]}`);

const expectRefusal = ({ status, body }) => {
  expect(status).toBe(400);
  expect(body).toMatchObject({
    success: false,
    message: 'Period must not exceed 3660 days',
    error: { code: 'INVALID_PERIOD' },
  });
  expect(body.data).toBeUndefined();
};

beforeAll(async () => {
  const { partner, establishment } = await createPartnerWithEstablishment('active');
  tokens.partner = partner.accessToken;
  establishmentId = establishment.id;

  const admin = await createUserAndGetTokens({
    email: `period-limit-admin-${randomUUID()}@test.com`,
    phone: null,
    password: 'Admin123!@#',
    name: 'Period Limit Admin',
    role: 'admin',
    authMethod: 'email',
  });
  tokens.admin = admin.accessToken;
});

afterAll(async () => {
  await clearAllData();
});

describe.each(REQUESTS)('GET $path', (statistics) => {
  test('from/to: 3660 days are answered whole', async () => {
    const { status, body } = await ask(statistics, LONGEST);

    expect(status).toBe(200);
    expect(statistics.covered(body.data)).toEqual(statistics.expected);
  });

  test('from/to: 3661 days are refused', async () => {
    expectRefusal(await ask(statistics, A_DAY_MORE));
  });

  test('period: 3660d is answered', async () => {
    const { status } = await ask(statistics, { period: '3660d' });
    expect(status).toBe(200);
  });

  test('period: 3661d is refused', async () => {
    expectRefusal(await ask(statistics, { period: '3661d' }));
  });

  // What people can ask for today. The app offers the three codes. The panel
  // offers them and a range picked by hand, from 1 January 2024 — where its
  // calendar begins — through the current day; the range here ends years ahead
  // of it, so the panel's longest one keeps growing under the limit.
  test.each([
    [{ period: '7d' }],
    [{ period: '30d' }],
    [{ period: '90d' }],
    [{ from: '2024-01-01', to: '2032-12-31' }],
  ])('a period the screens offer is answered: %j', async (params) => {
    const { status } = await ask(statistics, params);
    expect(status).toBe(200);
  });
});

test('the refusal has the form a period that runs backwards gets', async () => {
  const [statistics] = REQUESTS;
  const tooLong = await ask(statistics, A_DAY_MORE);
  const inverted = await ask(statistics, { from: '2026-08-10', to: '2026-08-01' });

  expect(inverted.status).toBe(400);
  expect(tooLong.status).toBe(inverted.status);
  expect(Object.keys(tooLong.body).sort()).toEqual(Object.keys(inverted.body).sort());
  expect(tooLong.body.error).toEqual(inverted.body.error);
});
