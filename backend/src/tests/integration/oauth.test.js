/* eslint-env jest */
/* eslint comma-dangle: 0 */
/**
 * Integration: POST /api/v1/auth/oauth
 *
 * Drives the real controller → authService → pg-test chain with ONLY the
 * external provider boundary mocked: google-auth-library for Google, and the
 * global fetch to login.yandex.ru for Yandex. Verifies the provider whitelist,
 * provider branching, the new-user / existing-user / account-link paths against
 * the real schema, and the error-code → HTTP-status map: 401, 400 and 403
 * ACCOUNT_DEACTIVATED here; 403 OAUTH_EMAIL_NOT_VERIFIED in
 * oauth-unverified-takeover.test.js; 409 ACCOUNT_CONFLICT needs two sign-ups
 * racing and is not staged; 400 INVALID_PROVIDER is answered 422 by the
 * validator first (honesty audit 18.10.2026). Additive coverage of a
 * path that previously had none (Discovery Q8). The last block covers what an
 * account created here meets at the password login (POST /auth/login and the
 * admin panel's login): it has no password until «forgot password» sets one.
 *
 * google-auth-library is mocked via unstable_mockModule, so app (which imports
 * it transitively through oauthService) is dynamically imported AFTER the mock.
 */
import { jest } from '@jest/globals';
import { createHash, randomBytes } from 'crypto';

const mockVerifyIdToken = jest.fn();
const MockOAuth2Client = jest.fn();

jest.unstable_mockModule('google-auth-library', () => ({
  OAuth2Client: MockOAuth2Client,
}));

const request = (await import('supertest')).default;
const app = (await import('../../server.js')).default;
const { authenticateWithOAuth } = await import('../../services/authService.js');
const { clearAllData, query } = await import('../utils/database.js');
const { getUserByEmail, createTestUser } = await import('../utils/auth.js');
const { oauthProviderResponses } = await import('../fixtures/users.js');

const DUMMY_TOKEN = 'oauth-token-1234567890'; // satisfies the validator length (10–5000)

const yandexBody = (overrides = {}) => ({ ...oauthProviderResponses.yandex, ...overrides });

/** Point the in-process global fetch at a canned login.yandex.ru/info response. */
function mockYandexInfo(body, ok = true, status = 200) {
  global.fetch = jest.fn().mockResolvedValue({ ok, status, json: async () => body });
}

const postOAuth = (payload) =>
  request(app).post('/api/v1/auth/oauth').send(payload);

/**
 * Seed a password-reset token row directly: the service emails the raw token
 * and stores only its SHA-256, so a test that needs a working link writes the
 * row itself (the same way auth-password-reset.test.js does).
 */
async function seedResetToken(userId) {
  const rawToken = randomBytes(32).toString('hex');
  await query(
    `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, NOW() + interval '30 minutes')`,
    [userId, createHash('sha256').update(rawToken).digest('hex')],
  );
  return rawToken;
}

let savedFetch;

beforeAll(() => {
  savedFetch = global.fetch;
});

beforeEach(async () => {
  await clearAllData();
  // resetMocks:true wipes the factory impl each test (feedback_jest_resetmocks).
  MockOAuth2Client.mockImplementation(() => ({ verifyIdToken: mockVerifyIdToken }));
});

afterAll(async () => {
  global.fetch = savedFetch;
  await clearAllData();
});

describe('POST /api/v1/auth/oauth — provider whitelist', () => {
  // Validation failures are 422 (express-validator handleValidationErrors),
  // distinct from the controller's OAuth error map (400/401/403/409).
  test('rejects an unknown provider with a validation error', async () => {
    const res = await postOAuth({ provider: 'facebook', token: DUMMY_TOKEN }).expect(422);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('rejects a missing token', async () => {
    const res = await postOAuth({ provider: 'yandex' }).expect(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /api/v1/auth/oauth — Yandex', () => {
  test('creates a new user on first login (password_hash NULL) and returns a token pair', async () => {
    mockYandexInfo(yandexBody());

    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);

    expect(res.body.data.user.email).toBe('yandex-user@yandex.ru');
    expect(res.body.data.user.authMethod).toBe('yandex');
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.refreshToken).toBeTruthy();
    expect(res.body.data.tokenType).toBe('Bearer');

    const inDb = await getUserByEmail('yandex-user@yandex.ru');
    expect(inDb.oauth_provider_id).toBe(String(oauthProviderResponses.yandex.id));
    expect(inDb.password_hash).toBeNull();
  });

  test('logs the same user in on a second login (no duplicate row)', async () => {
    mockYandexInfo(yandexBody());
    const first = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);

    mockYandexInfo(yandexBody());
    const second = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);

    expect(second.body.data.user.id).toBe(first.body.data.user.id);
  });

  test('links onto an existing password account with the same (verified) email', async () => {
    const shared = await createTestUser({
      email: 'shared@yandex.ru',
      phone: '+375291112233',
      password: 'Test123!@#',
      name: 'Shared',
      authMethod: 'email',
    });
    // createTestUser writes email_verified = false; the link path is for a
    // record whose address IS confirmed (an unconfirmed one passes to the
    // signer instead — oauth-unverified-takeover.test.js).
    await query('UPDATE users SET email_verified = true WHERE id = $1', [shared.id]);

    mockYandexInfo(yandexBody({ default_email: 'shared@yandex.ru' }));
    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);

    expect(res.body.data.user.email).toBe('shared@yandex.ru');
    const inDb = await getUserByEmail('shared@yandex.ru');
    expect(inDb.auth_method).toBe('yandex'); // auth_method flipped on link
  });

  test('maps a non-ok Yandex response to 401 INVALID_TOKEN', async () => {
    mockYandexInfo({}, false, 401);
    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  test('maps a Yandex account without an email to 400 OAUTH_NO_EMAIL', async () => {
    mockYandexInfo(yandexBody({ id: 5, default_email: undefined }));
    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(400);
    expect(res.body.error.code).toBe('OAUTH_NO_EMAIL');
  });
});

describe('POST /api/v1/auth/oauth — Yandex token issued to another application', () => {
  // Yandex answers login.yandex.ru/info for any valid token and names the
  // application it was issued to. Only our own application's tokens sign in
  // (config/oauth.js) — the Yandex side of the audience check Google has.
  const FOREIGN_APP = 'another-yandex-app-client-id';

  const savedClientIds = process.env.YANDEX_CLIENT_ID;
  beforeEach(() => {
    delete process.env.YANDEX_CLIENT_ID;
  });
  afterAll(() => {
    if (savedClientIds === undefined) delete process.env.YANDEX_CLIENT_ID;
    else process.env.YANDEX_CLIENT_ID = savedClientIds;
  });

  test('does not sign into an existing account with the same e-mail, and links nothing', async () => {
    const existing = await createTestUser({
      email: 'owner@yandex.ru',
      phone: '+375291112244',
      password: 'Test123!@#',
      name: 'Owner',
      authMethod: 'email',
    });
    await query('UPDATE users SET email_verified = true WHERE id = $1', [existing.id]);

    mockYandexInfo(yandexBody({ client_id: FOREIGN_APP, default_email: 'owner@yandex.ru' }));
    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(401);

    expect(res.body.error.code).toBe('INVALID_TOKEN');
    expect(res.body.data).toBeUndefined();

    // The account stays as it was: not switched to Yandex, no session opened.
    const inDb = await getUserByEmail('owner@yandex.ru');
    expect(inDb.auth_method).toBe('email');
    expect(inDb.oauth_provider_id).toBeNull();
    const { rows } = await query('SELECT id FROM refresh_tokens WHERE user_id = $1', [existing.id]);
    expect(rows).toHaveLength(0);
  });

  test('does not create an account either', async () => {
    mockYandexInfo(yandexBody({ client_id: FOREIGN_APP }));
    await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(401);

    expect(await getUserByEmail(oauthProviderResponses.yandex.default_email)).toBeNull();
  });

  test('an application listed in YANDEX_CLIENT_ID signs in as usual', async () => {
    process.env.YANDEX_CLIENT_ID = `${oauthProviderResponses.yandex.client_id},${FOREIGN_APP}`;
    mockYandexInfo(yandexBody({ client_id: FOREIGN_APP }));

    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);
    expect(res.body.data.user.email).toBe(oauthProviderResponses.yandex.default_email);
  });
});

describe('POST /api/v1/auth/oauth — Google', () => {
  test('creates a new Google user (id_token verified via the mocked library)', async () => {
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => oauthProviderResponses.google,
    });

    const res = await postOAuth({ provider: 'google', token: DUMMY_TOKEN }).expect(200);

    expect(res.body.data.user.email).toBe('google-user@gmail.com');
    expect(res.body.data.user.authMethod).toBe('google');

    const inDb = await getUserByEmail('google-user@gmail.com');
    expect(inDb.oauth_provider_id).toBe('google-sub-42');
  });

  test('maps an invalid id_token to 401 INVALID_TOKEN', async () => {
    mockVerifyIdToken.mockRejectedValue(new Error('Invalid token signature'));

    const res = await postOAuth({ provider: 'google', token: DUMMY_TOKEN }).expect(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  // A member of the error-code map the apps key on (mobile auth_provider,
  // web lib/auth/errors.ts): a switched-off account gets 403 ACCOUNT_DEACTIVATED.
  test('maps a switched-off account to 403 ACCOUNT_DEACTIVATED', async () => {
    mockVerifyIdToken.mockResolvedValue({ getPayload: () => oauthProviderResponses.google });
    await postOAuth({ provider: 'google', token: DUMMY_TOKEN }).expect(200);
    await query("UPDATE users SET is_active = FALSE WHERE email = 'google-user@gmail.com'");

    const res = await postOAuth({ provider: 'google', token: DUMMY_TOKEN }).expect(403);
    expect(res.body.error.code).toBe('ACCOUNT_DEACTIVATED');
    // Текст — литералом: его читает человек (прежде «This account has been deactivated»).
    expect(res.body.error.message).toBe('Учётная запись отключена. Если это ошибка — напишите в поддержку: support@nirivio.by');
  });
});

describe('password login into an account created through OAuth', () => {
  // OAuth sign-up stores password_hash NULL. A typed password is refused like
  // any wrong one — the same 401 body as for an e-mail nobody registered, never
  // a 500 that sets the account apart. «Forgot password» gives the account a
  // password, and from then on it logs in with it like any other.
  const OAUTH_EMAIL = oauthProviderResponses.yandex.default_email;
  const TYPED_PASSWORD = 'Some-Password-123';

  const signUpWithYandex = async () => {
    mockYandexInfo(yandexBody());
    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);
    return res.body.data.user;
  };

  const postLogin = (path, email, password) =>
    request(app).post(path).send({ email, password });

  // The admin panel's login calls the same verifyCredentials but writes its
  // own 401 body (adminController.js) — both doors are pinned.
  test.each([
    ['/api/v1/auth/login'],
    ['/api/v1/admin/auth/login'],
  ])('POST %s: 401 INVALID_CREDENTIALS, the same body as for an unknown e-mail', async (path) => {
    await signUpWithYandex();

    const oauthAccount = await postLogin(path, OAUTH_EMAIL, TYPED_PASSWORD);
    const unknownEmail = await postLogin(path, 'nobody-here@yandex.ru', TYPED_PASSWORD);

    expect(oauthAccount.status).toBe(401);
    expect(oauthAccount.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(oauthAccount.body).toEqual(unknownEmail.body);
  });

  test('after «forgot password» the account logs in with the new password', async () => {
    const user = await signUpWithYandex();
    const rawToken = await seedResetToken(user.id);
    await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: rawToken, password: 'NewPass456' })
      .expect(200);

    const login = await postLogin('/api/v1/auth/login', OAUTH_EMAIL, 'NewPass456');

    expect(login.status).toBe(200);
    expect(login.body.data.user.id).toBe(user.id);
    // Premise: still a Yandex account — the password, not auth_method, decides.
    expect(login.body.data.user.authMethod).toBe('yandex');
  });
});

describe('POST /api/v1/auth/oauth — the answer says whether the e-mail is confirmed', () => {
  // The answer to a login through Google or Yandex carries emailVerified as
  // GET /auth/me does — the stored flag, read back after the login wrote it.
  // Without it the app took the e-mail for unconfirmed until its next start
  // (mobile/lib/models/user.dart: no key → false) and, with the rule «a new
  // review only from a confirmed e-mail», would ask a code of a person whose
  // address the provider had proven. One test per path of authenticateWithOAuth:
  // a new account, a second login, a link onto a confirmed e-mail account, a
  // takeover of an unconfirmed one.
  const storedFlag = async (email) => (await getUserByEmail(email)).email_verified;

  test('a new Yandex account: true — Yandex proves its address', async () => {
    mockYandexInfo(yandexBody());

    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);

    expect(res.body.data.user.emailVerified).toBe(true);
    expect(await storedFlag('yandex-user@yandex.ru')).toBe(true);
  });

  test('a new Google account whose address Google confirmed: true', async () => {
    mockVerifyIdToken.mockResolvedValue({ getPayload: () => oauthProviderResponses.google });

    const res = await postOAuth({ provider: 'google', token: DUMMY_TOKEN }).expect(200);

    expect(res.body.data.user.emailVerified).toBe(true);
    expect(await storedFlag('google-user@gmail.com')).toBe(true);
  });

  test('a new Google account whose address Google has not confirmed: false, not a fixed true', async () => {
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({ ...oauthProviderResponses.google, email_verified: false }),
    });

    const res = await postOAuth({ provider: 'google', token: DUMMY_TOKEN }).expect(200);

    expect(res.body.data.user.emailVerified).toBe(false);
    expect(await storedFlag('google-user@gmail.com')).toBe(false);
  });

  // The second login through Google, where the stored flag and the provider's
  // word may part, has a block of its own below.
  test('a second Yandex login: true', async () => {
    mockYandexInfo(yandexBody());
    await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);

    mockYandexInfo(yandexBody());
    const second = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);

    expect(second.body.data.user.emailVerified).toBe(true);
  });

  test.each([
    ['Google', 'google', () => mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({ ...oauthProviderResponses.google, email: 'registered@gmail.com' }),
    }), 'registered@gmail.com'],
    ['Yandex', 'yandex', () => mockYandexInfo(yandexBody({ default_email: 'registered@yandex.ru' })), 'registered@yandex.ru'],
  ])('registered by e-mail, the code never entered — first login through %s with the same address: true', async (_name, provider, arrange, email) => {
    // createTestUser writes email_verified = false — a registration whose code
    // was never entered; the provider's proof takes the account over
    // (authService takeOverUnverifiedAccount) and confirms the address.
    await createTestUser({ email, password: 'Test123!@#', name: 'Registered', authMethod: 'email' });
    expect(await storedFlag(email)).toBe(false);
    arrange();

    const res = await postOAuth({ provider, token: DUMMY_TOKEN }).expect(200);

    expect(res.body.data.user.emailVerified).toBe(true);
    expect(await storedFlag(email)).toBe(true);
  });

  test('an e-mail account whose address is already confirmed, linked through Yandex: true', async () => {
    const shared = await createTestUser({
      email: 'confirmed@yandex.ru', password: 'Test123!@#', name: 'Confirmed', authMethod: 'email',
    });
    await query('UPDATE users SET email_verified = true WHERE id = $1', [shared.id]);
    mockYandexInfo(yandexBody({ default_email: 'confirmed@yandex.ru' }));

    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);

    expect(res.body.data.user.id).toBe(shared.id);
    expect(res.body.data.user.emailVerified).toBe(true);
  });
});

describe('POST /api/v1/auth/oauth — a second login confirms the e-mail once the provider has', () => {
  // An account made before Google confirmed its address is stored as «not
  // confirmed», and its person would need a code from a letter to leave a
  // review. Once Google has confirmed the address, the next login confirms the
  // e-mail (finding 10 of the thread «Отзыв без текста», the Coordinator's word
  // of 10.12.2026). The rule: the flag turns true only when the provider has
  // confirmed the address AND it is the account's own — another one, changed at
  // the provider since, says nothing about it. It never turns back to false,
  // and a refused login writes nothing.
  const OWN = 'google-user@gmail.com';
  const CHANGED = 'google-user-changed@gmail.com';

  const signInWithGoogle = (email, confirmed) => {
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({ ...oauthProviderResponses.google, email, email_verified: confirmed }),
    });
    return postOAuth({ provider: 'google', token: DUMMY_TOKEN });
  };

  /** The account, made by a login whose address Google had not confirmed yet. */
  const unconfirmedAccount = async () => {
    const res = await signInWithGoogle(OWN, false).expect(200);
    expect(res.body.data.user.emailVerified).toBe(false); // the premise
    return res.body.data.user.id;
  };

  const storedUser = async (id) => (await query(
    'SELECT email, email_verified, last_login_at FROM users WHERE id = $1',
    [id],
  )).rows[0];

  // All eight combinations of the three inputs, the outcome written out by the
  // rule. The answer carries the stored flag, not this login's word of the
  // provider — in three of the rows the two differ, so the test can tell.
  test.each([
    // stored before, Google says «confirmed», of the address → stored after
    [false, true, OWN, true],
    [false, true, CHANGED, false],
    [false, false, OWN, false],
    [false, false, CHANGED, false],
    [true, true, OWN, true],
    [true, true, CHANGED, true],
    [true, false, OWN, true],
    [true, false, CHANGED, true],
  ])('stored %s, Google says confirmed=%s of %s → %s, in the database and in the answer', async (before, says, address, after) => {
    const id = await unconfirmedAccount();
    await query('UPDATE users SET email_verified = $1 WHERE id = $2', [before, id]);

    const res = await signInWithGoogle(address, says).expect(200);

    expect(res.body.data.user.id).toBe(id);
    expect(res.body.data.user.emailVerified).toBe(after);
    // The account keeps its own address, whatever the provider's is now.
    expect(await storedUser(id)).toMatchObject({ email: OWN, email_verified: after });
  });

  test('through Yandex as well: its word is always «confirmed»', async () => {
    mockYandexInfo(yandexBody());
    const first = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);
    const { id } = first.body.data.user;
    await query('UPDATE users SET email_verified = false WHERE id = $1', [id]);

    const res = await postOAuth({ provider: 'yandex', token: DUMMY_TOKEN }).expect(200);

    expect(res.body.data.user.id).toBe(id);
    expect(res.body.data.user.emailVerified).toBe(true);
    expect(await storedUser(id)).toMatchObject({ email_verified: true });
  });

  // oauthService already hands the address over in this form; the service does
  // not count on it here, as it does not in its lookup by e-mail.
  test('the provider\'s address is compared in the form the account keeps: lower case, no spaces around', async () => {
    const id = await unconfirmedAccount();

    const { user } = await authenticateWithOAuth({
      provider: 'google',
      providerId: oauthProviderResponses.google.sub,
      email: '  Google-User@Gmail.COM ',
      name: 'Google Пользователь',
      avatarUrl: null,
      emailVerified: true,
    }, { reserveNewAccount: async () => { throw new Error('no new account is made here'); } });

    expect(user.id).toBe(id);
    expect(user.email_verified).toBe(true);
    expect(await storedUser(id)).toMatchObject({ email_verified: true });
  });

  test.each([
    ['a panel account (admin)', "role = 'admin'", 'OAUTH_EMAIL_NOT_VERIFIED'],
    ['a panel account (viewer)', "role = 'viewer'", 'OAUTH_EMAIL_NOT_VERIFIED'],
    ['the seed house', 'is_service_account = TRUE', 'OAUTH_EMAIL_NOT_VERIFIED'],
    ['a switched-off account', 'is_active = FALSE', 'ACCOUNT_DEACTIVATED'],
  ])('%s: refused as before, neither the flag nor the login time written', async (_account, change, code) => {
    const id = await unconfirmedAccount();
    await query(`UPDATE users SET ${change}, last_login_at = NULL WHERE id = $1`, [id]);

    const res = await signInWithGoogle(OWN, true).expect(403);

    expect(res.body.error.code).toBe(code);
    expect(await storedUser(id)).toMatchObject({ email_verified: false, last_login_at: null });
  });
});

describe('a review right after a login through Google or Yandex — no code asked', () => {
  // The provider has proven the address: the login confirms the e-mail
  // (authenticateWithOAuth), and the first review goes through without the
  // code a registration by e-mail needs — a new review is taken only from a
  // confirmed e-mail (reviewService.createReview, EMAIL_NOT_VERIFIED).
  let establishmentId;

  beforeEach(async () => {
    const { rows: [partner] } = await query(
      `INSERT INTO users (id, email, password_hash, name, role, auth_method)
       VALUES (gen_random_uuid(), 'oauth-review-partner@test.com', 'hash', 'Партнёр', 'partner', 'email')
       RETURNING id`
    );
    const { rows: [card] } = await query(
      `INSERT INTO establishments (
         id, partner_id, name, slug, description, city, address, latitude, longitude,
         categories, cuisines, status, review_count, working_hours, price_range, created_at, updated_at
       ) VALUES (
         gen_random_uuid(), $1, 'Васильки', gen_random_uuid()::text, 'Кафе', 'Минск', 'ул. Ленина, 1',
         53.9, 27.5, ARRAY['Кафе'], ARRAY['Европейская'], 'active', 0, '{}'::jsonb, '$$', NOW(), NOW()
       ) RETURNING id`,
      [partner.id]
    );
    establishmentId = card.id;
  });

  /** A review by the person `login` answered, with that login's token. */
  const postReview = (login) => request(app)
    .post('/api/v1/reviews')
    .set('Authorization', `Bearer ${login.body.data.accessToken}`)
    .send({ establishmentId, rating: 5, content: 'Вкусно и быстро, приду ещё' });

  test.each([
    ['Yandex', 'yandex', () => mockYandexInfo(yandexBody())],
    ['Google', 'google', () => mockVerifyIdToken.mockResolvedValue({ getPayload: () => oauthProviderResponses.google })],
  ])('%s: the token of the login writes a review at once — 201', async (_name, provider, arrange) => {
    arrange();
    const login = await postOAuth({ provider, token: DUMMY_TOKEN }).expect(200);

    const res = await postReview(login).expect(201);

    expect(res.body.data.review.user_id).toBe(login.body.data.user.id);
  });

  test('Google, the address confirmed after the account was made: refused at first, after the next login — 201', async () => {
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({ ...oauthProviderResponses.google, email_verified: false }),
    });
    const early = await postOAuth({ provider: 'google', token: DUMMY_TOKEN }).expect(200);
    const refused = await postReview(early).expect(422);
    expect(refused.body.error.code).toBe('EMAIL_NOT_VERIFIED');

    mockVerifyIdToken.mockResolvedValue({ getPayload: () => oauthProviderResponses.google });
    const login = await postOAuth({ provider: 'google', token: DUMMY_TOKEN }).expect(200);
    const res = await postReview(login).expect(201);

    expect(login.body.data.user.id).toBe(early.body.data.user.id);
    expect(res.body.data.review.user_id).toBe(login.body.data.user.id);
  });
});
