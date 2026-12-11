/* eslint-env jest */
/* eslint comma-dangle: 0 */
/**
 * «Один человек — один отзыв заведению» держится и после удаления учётки
 * (слово Координатора 11.12.2026), и между живыми учётками одного ящика.
 *
 * До этой правки удаление учётки снимало правило: отзыв оставался под «Гость»
 * и в оценке, почта и номер провайдера стирались, и тот же человек писал тому
 * же заведению снова. Теперь рядом с отзывом остаётся отпечаток автора
 * (services/reviewAuthorMarks.js, миграция 044).
 *
 * Тексты и коды — литералами, из утверждённого плана.
 */
import { randomUUID } from 'crypto';
import { jest } from '@jest/globals';

const mockVerifyIdToken = jest.fn();
const MockOAuth2Client = jest.fn();

jest.unstable_mockModule('google-auth-library', () => ({
  OAuth2Client: MockOAuth2Client,
}));

const request = (await import('supertest')).default;
const app = (await import('../../server.js')).default;
const { default: logger } = await import('../../utils/logger.js');
const { default: redisClient, connectRedis } = await import('../../config/redis.js');
const { anonymiseAccount, lockAccount } = await import('../../services/accountDeletionService.js');
const AdminReviewService = await import('../../services/adminReviewService.js');
const { blockUser } = await import('../../services/adminUserService.js');
const { marksOf } = await import('../../services/reviewAuthorMarks.js');
const { clearAllData, query, getClient } = await import('../utils/database.js');
const { createUserAndGetTokens } = await import('../utils/auth.js');
const {
  createAdminAndGetToken, createPartnerWithEstablishment, createTestReview,
} = await import('../utils/adminTestHelpers.js');

const SECRET = 'test-only-review-author-secret-0123456789';
const OTHER_SECRET = 'test-only-another-author-secret-0123456789';
const OTHER_ACCOUNT_TEXT = 'Вы уже оставляли отзыв этому заведению с другой учётной записи. '
  + 'От одного человека принимается один отзыв. Если это ошибка, напишите нам: support@nirivio.by';

/** Учётка с готовым сеансом: по почте или с привязанным Google / Яндексом. */
const person = async ({
  email = `p-${randomUUID()}@example.by`, verified = true, provider = null, providerId = null,
} = {}) => {
  const created = await createUserAndGetTokens({
    email, password: 'Person123!@#', name: 'Иван Тестов', role: 'user', authMethod: 'email', emailVerified: verified,
  });
  if (provider) {
    await query('UPDATE users SET auth_method = $2, oauth_provider_id = $3 WHERE id = $1',
      [created.user.id, provider, providerId]);
  }
  return { id: created.user.id, token: created.accessToken };
};

const place = async () => (await createPartnerWithEstablishment('active')).establishment.id;

const writeReview = (token, placeId, rating = 1) => request(app)
  .post('/api/v1/reviews')
  .set('Authorization', `Bearer ${token}`)
  .send({ establishmentId: placeId, rating, content: 'Холодный суп' });

const deleteAccount = (token) => request(app)
  .delete('/api/v1/auth/account')
  .set('Authorization', `Bearer ${token}`)
  .send({ confirmation: 'УДАЛИТЬ' });

/** Вход через Яндекс или Google настоящим маршрутом; подменены только сами сервисы. */
const signIn = async (provider, { id, email }) => {
  if (provider === 'yandex') {
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id, client_id: 'bad2912d12db4c59a71511239a68c564', default_email: email, display_name: 'Иван',
      }),
    }));
  } else {
    MockOAuth2Client.mockImplementation(() => ({ verifyIdToken: mockVerifyIdToken }));
    mockVerifyIdToken.mockResolvedValue({
      getPayload: () => ({ sub: id, email, name: 'Иван', email_verified: true }),
    });
  }
  const { body } = await request(app).post('/api/v1/auth/oauth')
    .send({ provider, token: 'oauth-token-1234567890' }).expect(200);
  return { id: body.data.user.id, token: body.data.accessToken };
};

const marks = async () => (await query('SELECT mark, review_id FROM review_author_marks')).rows;

const reviewIdOf = async (userId, placeId) => (await query(
  'SELECT id FROM reviews WHERE user_id = $1 AND establishment_id = $2', [userId, placeId],
)).rows[0].id;

const rating = async (placeId) => (await query(
  'SELECT average_rating::float8 AS average, review_count AS count FROM establishments WHERE id = $1', [placeId],
)).rows[0];

const isErased = async (userId) => (await query(
  'SELECT email, oauth_provider_id, name, is_active FROM users WHERE id = $1', [userId],
)).rows[0];

const ERASED = { email: null, oauth_provider_id: null, name: 'Гость', is_active: false };

let savedFetch;

beforeAll(() => { savedFetch = global.fetch; });

beforeEach(async () => {
  await clearAllData();
  process.env.REVIEW_AUTHOR_SECRET = SECRET;
});

afterEach(() => {
  process.env.REVIEW_AUTHOR_SECRET = '';
  global.fetch = savedFetch;
  jest.restoreAllMocks();
});

afterAll(async () => {
  await clearAllData();
  if (redisClient.isOpen) await redisClient.quit();
});

// ============================================================================

describe('удалил учётку, завёл новую — второй отзыв тому же заведению не принят', () => {
  test.each(['yandex', 'google'])('тот же %s: 409; другому заведению — можно; оценка не сдвинулась', async (provider) => {
    const account = { id: '90210', email: 'ivan@example.by' };
    const here = await place();
    const elsewhere = await place();

    const first = await signIn(provider, account);
    await writeReview(first.token, here, 2).expect(201);
    const before = await rating(here);
    await deleteAccount(first.token).expect(200);
    expect(await isErased(first.id)).toEqual(ERASED);
    expect(await rating(here)).toEqual(before);

    const second = await signIn(provider, account);
    expect(second.id).not.toBe(first.id);
    const refused = await writeReview(second.token, here, 1).expect(409);
    expect(refused.body.message).toBe(OTHER_ACCOUNT_TEXT);
    expect(refused.body.error).toEqual({ code: 'DUPLICATE_REVIEW', details: { reason: 'other_account' } });
    expect(await rating(here)).toEqual({ average: 2, count: 1 });

    await writeReview(second.token, elsewhere, 5).expect(201);
  });

  // [случай, прежняя учётка, новая учётка, принят ли отзыв]
  test.each([
    ['тот же номер Google, другая почта',
      { provider: 'google', providerId: 'g-1', email: 'old@example.by' },
      { provider: 'google', providerId: 'g-1', email: 'new@example.by' }, 409],
    ['тот же номер Яндекса, другая почта',
      { provider: 'yandex', providerId: '7', email: 'old@example.by' },
      { provider: 'yandex', providerId: '7', email: 'new@example.by' }, 409],
    ['Google → почта и пароль, адрес тот же',
      { provider: 'google', providerId: 'g-1', email: 'ivan@example.by' }, { email: 'ivan@example.by' }, 409],
    ['почта и пароль → Яндекс, адрес тот же',
      { email: 'ivan@yandex.ru' }, { provider: 'yandex', providerId: '7', email: 'ivan@yandex.by' }, 409],
    ['та же почта с меткой «+»', { email: 'ivan@gmail.com' }, { email: 'i.van+2@gmail.com' }, 409],
    ['тот же номер, но у другого сервиса',
      { provider: 'google', providerId: '7', email: 'a@example.by' },
      { provider: 'yandex', providerId: '7', email: 'b@example.by' }, 201],
    ['посторонний', { email: 'a@example.by' }, { email: 'b@example.by' }, 201],
  ])('%s', async (_name, before, after, status) => {
    const here = await place();
    const old = await person(before);
    await writeReview(old.token, here).expect(201);
    await deleteAccount(old.token).expect(200);

    const back = await person(after);
    await writeReview(back.token, here).expect(status);
  });

  test('почта прежней учётки не подтверждена — её настоящему хозяину не отказывают', async () => {
    const here = await place();
    const squatter = await person({ email: 'owner@example.by', verified: false });
    // Отзыв до правила о почте: через сервер сегодня не оставить.
    await createTestReview(squatter.id, here, { rating: 1, content: 'Чужими руками' });
    await deleteAccount(squatter.token).expect(200);
    expect(await marks()).toEqual([]);

    const owner = await person({ email: 'owner@example.by' });
    await writeReview(owner.token, here).expect(201);
  });

  test('заведение названо заглавными буквами — отказ тот же', async () => {
    const here = await place();
    const old = await person({ email: 'ivan@example.by' });
    await writeReview(old.token, here).expect(201);
    await deleteAccount(old.token).expect(200);

    const back = await person({ email: 'ivan@example.by' });
    await writeReview(back.token, here.toUpperCase()).expect(409);
  });

  test('отказ не тратит дневной счёт отзывов', async () => {
    // Без Redis счёта нет вовсе, и проверять было бы нечего.
    if (!redisClient.isReady) await connectRedis();
    expect(redisClient.isReady).toBe(true);
    const here = await place();
    const old = await person({ email: 'ivan@example.by' });
    await writeReview(old.token, here).expect(201);
    await deleteAccount(old.token).expect(200);

    const back = await person({ email: 'ivan@example.by' });
    await writeReview(back.token, await place()).expect(201);
    await writeReview(back.token, here).expect(409);
    const quota = await request(app).get('/api/v1/reviews/quota')
      .set('Authorization', `Bearer ${back.token}`).expect(200);
    expect(quota.body.data.quota.used).toBe(1);
  });
});

describe('у каких отзывов остаётся отпечаток', () => {
  const backAgain = async (here) => {
    const back = await person({ email: 'ivan@example.by' });
    return writeReview(back.token, here);
  };

  /** Автор с отзывом; `act` делает с отзывом что-то до удаления учётки. */
  const deletedAfter = async (act) => {
    const here = await place();
    const author = await person({ email: 'ivan@example.by' });
    await writeReview(author.token, here).expect(201);
    const { user: admin } = await createAdminAndGetToken();
    await act({ author, reviewId: await reviewIdOf(author.id, here), adminId: admin.id });
    return { here, author };
  };
  const ownDelete = (author, reviewId) => request(app).delete(`/api/v1/reviews/${reviewId}`)
    .set('Authorization', `Bearer ${author.token}`).expect(200);

  test('скрыт модератором — отпечаток есть', async () => {
    const { here, author } = await deletedAfter(({ reviewId, adminId }) =>
      AdminReviewService.setVisibility(reviewId, false, adminId));
    await deleteAccount(author.token).expect(200);
    expect((await backAgain(here)).status).toBe(409);
  });

  test('удалён модератором — отпечаток есть', async () => {
    const { here, author } = await deletedAfter(({ reviewId, adminId }) =>
      AdminReviewService.deleteReview(reviewId, adminId, 'Спам'));
    await deleteAccount(author.token).expect(200);
    expect((await backAgain(here)).status).toBe(409);
  });

  test('скрыт модератором, затем удалён самим автором — отпечаток есть', async () => {
    const { here, author } = await deletedAfter(async ({ author: own, reviewId, adminId }) => {
      await AdminReviewService.setVisibility(reviewId, false, adminId);
      await ownDelete(own, reviewId);
    });
    await deleteAccount(author.token).expect(200);
    expect((await backAgain(here)).status).toBe(409);
  });

  test('удалён самим автором — отпечатка нет, написать заново можно', async () => {
    const { here, author } = await deletedAfter(({ author: own, reviewId }) => ownDelete(own, reviewId));
    await deleteAccount(author.token).expect(200);
    expect(await marks()).toEqual([]);
    expect((await backAgain(here)).status).toBe(201);
  });

  test('скрыт блокировкой автора, учётку удалил оператор — отпечаток есть', async () => {
    const { here, author } = await deletedAfter(({ author: own, adminId }) => blockUser(own.id, 'Спам', adminId));
    const client = await getClient();
    try {
      await client.query('BEGIN');
      await anonymiseAccount(client, await lockAccount(client, author.id), { label: 'operator_script:delete-account' });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    expect((await backAgain(here)).status).toBe(409);
  });

  test('заведение удалено — отпечаток ушёл вместе с отзывом', async () => {
    const here = await place();
    const author = await person({ email: 'ivan@example.by' });
    await writeReview(author.token, here).expect(201);
    await deleteAccount(author.token).expect(200);
    expect(await marks()).toHaveLength(1);

    await query('DELETE FROM establishments WHERE id = $1', [here]);
    expect(await marks()).toEqual([]);
  });
});

describe('отпечаток не называет человека', () => {
  test('в таблице — 32 байта и номер отзыва; у двух заведений отпечатки разные', async () => {
    const author = await person({ provider: 'google', providerId: 'g-1', email: 'ivan@example.by' });
    const places = [await place(), await place()];
    for (const here of places) await writeReview(author.token, here).expect(201);
    await deleteAccount(author.token).expect(200);

    const { rows: columns } = await query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'review_author_marks' ORDER BY 1",
    );
    expect(columns.map((c) => c.column_name)).toEqual(['mark', 'review_id']);
    const rows = await marks();
    // Два заведения × (номер Google + почта).
    expect(rows).toHaveLength(4);
    expect(rows.every(({ mark }) => mark.length === 32)).toBe(true);
    expect(new Set(rows.map(({ mark }) => mark.toString('hex'))).size).toBe(4);
  });

  test('отпечаток зависит от секрета: с другим секретом он ничего не значит', async () => {
    const here = await place();
    const author = await person({ email: 'ivan@example.by' });
    await writeReview(author.token, here).expect(201);
    await deleteAccount(author.token).expect(200);

    process.env.REVIEW_AUTHOR_SECRET = OTHER_SECRET;
    const back = await person({ email: 'ivan@example.by' });
    await writeReview(back.token, here).expect(201);
  });

  test('в журнал сервера не попадают ни почта, ни номер Google, ни отпечаток, ни секрет — и при сбое тоже', async () => {
    const lines = [];
    for (const level of ['error', 'warn', 'info', 'debug']) {
      jest.spyOn(logger, level).mockImplementation((...args) => { lines.push(JSON.stringify(args)); });
    }
    const author = await person({ provider: 'google', providerId: 'google-number-777', email: 'ivan-logs@example.by' });
    const here = await place();
    await writeReview(author.token, here).expect(201);
    const made = marksOf(SECRET, {
      auth_method: 'google', oauth_provider_id: 'google-number-777', email: 'ivan-logs@example.by', email_verified: true,
    }, here).map((mark) => mark.toString('hex'));
    await query('ALTER TABLE review_author_marks ADD CONSTRAINT refuse_all CHECK (false) NOT VALID');
    try {
      await deleteAccount(author.token).expect(200);
    } finally {
      await query('ALTER TABLE review_author_marks DROP CONSTRAINT refuse_all');
    }

    // Якорь: строка о сбое отпечатка действительно написана.
    expect(lines.some((line) => line.includes('no review marks left'))).toBe(true);
    for (const secret of ['ivan-logs', 'google-number-777', SECRET, ...made]) {
      expect(lines.filter((line) => line.includes(secret))).toEqual([]);
    }
  });
});

describe('удаление учётки от отпечатков не зависит', () => {
  /** Таблицы нет, как на базе без миграции 044. */
  const withoutTable = async (work) => {
    await query('ALTER TABLE review_author_marks RENAME TO review_author_marks_away');
    try {
      await work();
    } finally {
      await query('ALTER TABLE review_author_marks_away RENAME TO review_author_marks');
    }
  };

  test('миграции 044 нет: учётка удалена целиком, новый отзыв принимается', async () => {
    const here = await place();
    const author = await person({ email: 'ivan@example.by' });
    await writeReview(author.token, here).expect(201);
    await query('INSERT INTO favorites (user_id, establishment_id) VALUES ($1, $2)', [author.id, here]);

    await withoutTable(async () => {
      await deleteAccount(author.token).expect(200);
      expect(await isErased(author.id)).toEqual(ERASED);
      expect((await query('SELECT 1 FROM favorites WHERE user_id = $1', [author.id])).rows).toEqual([]);

      const back = await person({ email: 'ivan@example.by' });
      await writeReview(back.token, here).expect(201);
    });
  });

  test('отпечаток не записался: учётка всё равно удалена', async () => {
    const here = await place();
    const author = await person({ email: 'ivan@example.by' });
    await writeReview(author.token, here).expect(201);
    await query('ALTER TABLE review_author_marks ADD CONSTRAINT refuse_all CHECK (false) NOT VALID');
    try {
      await deleteAccount(author.token).expect(200);
    } finally {
      await query('ALTER TABLE review_author_marks DROP CONSTRAINT refuse_all');
    }
    expect(await isErased(author.id)).toEqual(ERASED);
    expect(await marks()).toEqual([]);
  });

  test.each([['не задан', ''], ['короче 32 знаков', 'короткий-секрет']])(
    'секрет %s — выключено: к таблице не обращаются, отзыв после удаления принят',
    async (_name, secret) => {
      process.env.REVIEW_AUTHOR_SECRET = secret;
      const errors = jest.spyOn(logger, 'error');
      const here = await place();
      const author = await person({ email: 'ivan@example.by' });
      await writeReview(author.token, here).expect(201);

      await withoutTable(async () => {
        await deleteAccount(author.token).expect(200);
        const back = await person({ email: 'ivan@example.by' });
        await writeReview(back.token, here).expect(201);
      });
      // Обращение к таблице, которой нет, оставило бы строку об ошибке.
      expect(errors.mock.calls.filter(([line]) => /marks/.test(line))).toEqual([]);
    },
  );
});

describe('несколько живых учёток на один ящик — один отзыв', () => {
  test('ivan+1 и ivan+2: второй отзыв тому же заведению — 409, другому — 201; отпечатки для этого не нужны', async () => {
    process.env.REVIEW_AUTHOR_SECRET = '';
    const here = await place();
    const elsewhere = await place();
    const first = await person({ email: 'ivan+1@gmail.com' });
    const second = await person({ email: 'ivan+2@gmail.com' });
    await writeReview(first.token, here).expect(201);

    const refused = await writeReview(second.token, here).expect(409);
    expect(refused.body.message).toBe(OTHER_ACCOUNT_TEXT);
    await writeReview(second.token, elsewhere).expect(201);
  });

  test('разные ящики — оба отзыва приняты', async () => {
    const here = await place();
    await writeReview((await person({ email: 'ivan@mail.ru' })).token, here).expect(201);
    await writeReview((await person({ email: 'ivan@list.ru' })).token, here).expect(201);
  });

  test('отзыв с неподтверждённой почты на тот же ящик хозяину ящика не мешает', async () => {
    const here = await place();
    const squatter = await person({ email: 'owner+x@example.by', verified: false });
    await createTestReview(squatter.id, here, { rating: 1, content: 'Чужими руками' });
    await writeReview((await person({ email: 'owner@example.by' })).token, here).expect(201);
  });

  test('вторая учётка удалена, первая жива: живой учётке того же ящика — 409', async () => {
    const here = await place();
    const first = await person({ email: 'ivan+1@gmail.com' });
    const second = await person({ email: 'ivan+2@gmail.com' });
    await writeReview(second.token, here).expect(201);
    await deleteAccount(second.token).expect(200);
    await writeReview(first.token, here).expect(409);
  });
});
