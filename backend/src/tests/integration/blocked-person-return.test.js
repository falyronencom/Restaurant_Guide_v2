/* eslint-env jest */
/* eslint comma-dangle: 0 */
/**
 * Заблокированный модератором человек не возвращается, попросив поддержку
 * удалить учётку и заведя новую той же почтой, Google или Яндексом (слово
 * Координатора 11.12.2026, нитка «Отзыв без текста»).
 *
 * До этой правки удаление стирало почту и номер провайдера, и блокировка
 * кончалась вместе с учёткой. Теперь от заблокированного остаётся отметка
 * (services/blockedPersonMarks.js, миграция 045), и новая учётка получает тот
 * же отказ, что выключенная, — когда впервые докажет, чья она: входом через
 * Google или Яндекс либо кодом из письма.
 *
 * Что скрипт оператора говорит до «yes» — delete-account-script.test.js.
 * Тексты и коды — литералами.
 */
import { randomUUID } from 'crypto';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { jest } from '@jest/globals';

const mockVerifyIdToken = jest.fn();
const MockOAuth2Client = jest.fn();

jest.unstable_mockModule('google-auth-library', () => ({
  OAuth2Client: MockOAuth2Client,
}));

const request = (await import('supertest')).default;
const app = (await import('../../server.js')).default;
const { default: logger } = await import('../../utils/logger.js');
const { anonymiseAccount, lockAccount } = await import('../../services/accountDeletionService.js');
const { blockMarksOf } = await import('../../services/blockedPersonMarks.js');
const { runScript } = await import('../utils/runScript.js');
const { clearAllData, query, getClient } = await import('../utils/database.js');
const { createUserAndGetTokens } = await import('../utils/auth.js');
const { createAdminAndGetToken, createPartnerWithEstablishment } = await import('../utils/adminTestHelpers.js');

const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts');
const SECRET = 'test-only-review-author-secret-0123456789';
const OTHER_SECRET = 'test-only-another-author-secret-0123456789';
const PASSWORD = 'Person123!@#';

/** Отказ выключенной учётке при входе через Google или Яндекс — слово в слово. */
const REFUSED = {
  success: false,
  error: {
    code: 'ACCOUNT_DEACTIVATED',
    message: 'Учётная запись отключена. Если это ошибка — напишите в поддержку: support@nirivio.by',
  },
};

// Запуск скрипта оператора — отдельный процесс; 10 с впритык.
jest.setTimeout(30000);

let admin;
let savedFetch;

/** Учётка с готовым сеансом: по почте или с привязанным Google / Яндексом. */
const person = async ({
  email = `p-${randomUUID()}@example.by`, verified = true, provider = null, providerId = null,
} = {}) => {
  const created = await createUserAndGetTokens({
    email, password: PASSWORD, name: 'Иван Тестов', role: 'user', authMethod: 'email', emailVerified: verified,
  });
  if (provider) {
    await query('UPDATE users SET auth_method = $2, oauth_provider_id = $3 WHERE id = $1',
      [created.user.id, provider, providerId]);
  }
  return { id: created.user.id, token: created.accessToken, email };
};

/** Модератор блокирует или разблокирует — кнопкой панели. */
const moderator = (action, userId) => request(app)
  .post(`/api/v1/admin/users/${userId}/${action}`)
  .set('Authorization', `Bearer ${admin.accessToken}`)
  .send({ reason: 'Спам' })
  .expect(200);

/** Удаление по просьбе в поддержку — то, что делает скрипт оператора. */
const deleteBySupport = async (userId) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const account = await lockAccount(client, userId);
    await anonymiseAccount(client, account, { label: 'operator_script:delete-account' });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

const blockedAndDeleted = async (identity) => {
  const own = await person(identity);
  await moderator('block', own.id);
  await deleteBySupport(own.id);
  return own;
};

/** Вход через Яндекс или Google настоящим маршрутом; подменены только сами сервисы. */
const signIn = (provider, { id, email, confirmed = true }) => {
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
      getPayload: () => ({ sub: id, email, name: 'Иван', email_verified: confirmed }),
    });
  }
  return request(app).post('/api/v1/auth/oauth').send({ provider, token: 'oauth-token-1234567890' });
};

const register = (email) => request(app).post('/api/v1/auth/register')
  .send({ email, password: PASSWORD, name: 'Иван Тестов', authMethod: 'email' });

/** Зарегистрировался по почте; code — из письма. */
const registered = async (email) => {
  const { body } = await register(email).expect(201);
  const { id } = body.data.user;
  const { rows } = await query(
    'SELECT code FROM email_verification_codes WHERE user_id = $1 AND used_at IS NULL', [id],
  );
  return { id, token: body.data.accessToken, code: rows[0].code };
};

const enterCode = (token, code) => request(app).post('/api/v1/auth/verify-email-code')
  .set('Authorization', `Bearer ${token}`).send({ code });

const accountRow = async (id) => (await query(
  'SELECT email, email_verified, auth_method, oauth_provider_id, password_hash, name, is_active FROM users WHERE id = $1',
  [id],
)).rows[0];

const countOf = async (table) => (await query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n;

const blockMarks = async () => (await query('SELECT mark, user_id FROM blocked_person_marks')).rows;

/** Таблицы нет, как на базе без миграции 045. */
const withoutTable = async (work) => {
  await query('ALTER TABLE blocked_person_marks RENAME TO blocked_person_marks_away');
  try {
    await work();
  } finally {
    await query('ALTER TABLE blocked_person_marks_away RENAME TO blocked_person_marks');
  }
};

/** Отметка не записывается: таблица отвергает любую строку. */
const withRefusingTable = async (work) => {
  await query('ALTER TABLE blocked_person_marks ADD CONSTRAINT refuse_all CHECK (false) NOT VALID');
  try {
    await work();
  } finally {
    await query('ALTER TABLE blocked_person_marks DROP CONSTRAINT refuse_all');
  }
};

/** Строка журнала об отметках — что их не оставили или не искали. */
const ABOUT_MARKS = /mark of the blocked person|marks of blocked people/;

/** Строки журнала сервера, начиная с этого места. */
const serverLog = () => {
  const lines = [];
  for (const level of ['error', 'warn', 'info', 'debug']) {
    jest.spyOn(logger, level).mockImplementation((...args) => { lines.push(JSON.stringify(args)); });
  }
  return lines;
};

beforeAll(() => { savedFetch = global.fetch; });

beforeEach(async () => {
  await clearAllData();
  admin = await createAdminAndGetToken();
  process.env.REVIEW_AUTHOR_SECRET = SECRET;
});

afterEach(() => {
  process.env.REVIEW_AUTHOR_SECRET = '';
  global.fetch = savedFetch;
  jest.restoreAllMocks();
});

afterAll(async () => {
  await clearAllData();
});

// ============================================================================

describe('заблокирован, учётка удалена по просьбе: новая с той же личностью получает отказ', () => {
  test.each(['google', 'yandex'])('тот же %s: ответ тот же, что до удаления, и учётка не создана', async (provider) => {
    const account = { id: '90210', email: 'ivan@example.by' };
    const first = await signIn(provider, account);
    expect(first.status).toBe(200);
    const { id } = first.body.data.user;
    await moderator('block', id);
    const whileBlocked = await signIn(provider, account);

    await deleteBySupport(id);
    const accounts = await countOf('users');
    const afterDeletion = await signIn(provider, account);

    for (const answer of [whileBlocked, afterDeletion]) {
      expect(answer.status).toBe(403);
      expect(answer.body).toEqual(REFUSED);
    }
    expect(await countOf('users')).toBe(accounts);
  });

  // [случай, прежняя учётка, сервис входа, кто входит, ответ]
  test.each([
    ['тот же номер Google, другая почта',
      { provider: 'google', providerId: 'g-1', email: 'old@example.by' },
      'google', { id: 'g-1', email: 'new@example.by' }, 403],
    ['тот же номер Яндекса, другая почта',
      { provider: 'yandex', providerId: '7', email: 'old@example.by' },
      'yandex', { id: '7', email: 'new@example.by' }, 403],
    ['другой Google, почта та же',
      { provider: 'google', providerId: 'g-1', email: 'ivan@example.by' },
      'google', { id: 'g-2', email: 'ivan@example.by' }, 403],
    ['другой Google, почта та же с меткой «+»',
      { provider: 'google', providerId: 'g-1', email: 'ivan@example.by' },
      'google', { id: 'g-2', email: 'ivan+2@example.by' }, 403],
    ['почта и пароль → Яндекс, тот же ящик на другом домене Яндекса',
      { email: 'ivan.petrov@yandex.ru' },
      'yandex', { id: '7', email: 'ivan-petrov@ya.ru' }, 403],
    ['другой Google, почта та же, но Google её не подтвердил',
      { provider: 'google', providerId: 'g-1', email: 'ivan@example.by' },
      'google', { id: 'g-2', email: 'ivan@example.by', confirmed: false }, 200],
    ['тот же номер, но у другого сервиса',
      { provider: 'google', providerId: '7', email: 'a@example.by' },
      'yandex', { id: '7', email: 'b@example.by' }, 200],
    ['посторонний',
      { provider: 'google', providerId: 'g-1', email: 'a@example.by' },
      'google', { id: 'g-2', email: 'b@example.by' }, 200],
  ])('%s', async (_name, before, provider, after, status) => {
    await blockedAndDeleted(before);
    expect((await signIn(provider, after)).status).toBe(status);
  });

  test('почта и пароль: регистрация и неверный код молчат, отказ — на верном коде; отзыва не написать', async () => {
    await blockedAndDeleted({ email: 'ivan@example.by' });

    const back = await registered('ivan@example.by');
    const wrong = await enterCode(back.token, back.code === '000000' ? '111111' : '000000');
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CODE');

    const right = await enterCode(back.token, back.code);
    expect(right.status).toBe(403);
    expect(right.body).toEqual(REFUSED);
    expect((await accountRow(back.id)).email_verified).toBe(false);

    const { establishment } = await createPartnerWithEstablishment('active');
    const review = await request(app).post('/api/v1/reviews').set('Authorization', `Bearer ${back.token}`)
      .send({ establishmentId: establishment.id, rating: 1, content: 'Холодный суп' });
    expect(review.status).toBe(422);
    expect(review.body.error.code).toBe('EMAIL_NOT_VERIFIED');
  });

  test('неподтверждённая учётка на ту же почту: вход через Google её не забирает', async () => {
    await blockedAndDeleted({ email: 'ivan@example.by' });
    const squatted = await person({ email: 'ivan@example.by', verified: false });
    const before = await accountRow(squatted.id);

    const answer = await signIn('google', { id: 'g-1', email: 'ivan@example.by' });

    expect(answer.status).toBe(403);
    expect(answer.body).toEqual(REFUSED);
    expect(await accountRow(squatted.id)).toEqual(before);
  });

  test('тот же Google к другой, подтверждённой учётке не привязывается', async () => {
    await blockedAndDeleted({ provider: 'google', providerId: 'g-1', email: 'old@example.by' });
    const other = await person({ email: 'new@example.by' });
    const before = await accountRow(other.id);

    const answer = await signIn('google', { id: 'g-1', email: 'new@example.by' });

    expect(answer.status).toBe(403);
    expect(answer.body).toEqual(REFUSED);
    expect(await accountRow(other.id)).toEqual(before);
  });

  test('Google подтвердил почту позже, при повторном входе: отказ, почта осталась неподтверждённой', async () => {
    await blockedAndDeleted({ email: 'ivan@example.by' });
    const early = await signIn('google', { id: 'g-2', email: 'ivan@example.by', confirmed: false });
    expect(early.status).toBe(200);
    const again = await signIn('google', { id: 'g-2', email: 'ivan@example.by', confirmed: false });
    expect(again.status).toBe(200);

    const later = await signIn('google', { id: 'g-2', email: 'ivan@example.by', confirmed: true });

    expect(later.status).toBe(403);
    expect(later.body).toEqual(REFUSED);
    expect((await accountRow(early.body.data.user.id)).email_verified).toBe(false);
  });

  test('разблокирован и заблокирован снова: отказ', async () => {
    const own = await person({ provider: 'google', providerId: 'g-1' });
    await moderator('block', own.id);
    await moderator('unblock', own.id);
    await moderator('block', own.id);
    await deleteBySupport(own.id);

    expect((await signIn('google', { id: 'g-1', email: 'new@example.by' })).status).toBe(403);
  });

  test('удалил настоящий скрипт оператора: сервер узнаёт его отметку', async () => {
    const own = await person({ email: 'ivan@example.by' });
    await moderator('block', own.id);
    const script = runScript(resolve(SCRIPTS, 'delete-account.js'), [`--email=${own.email}`, '--yes'], {
      env: { ...process.env },
    });
    expect(script.status).toBe(0);

    const back = await registered('ivan@example.by');
    expect((await enterCode(back.token, back.code)).status).toBe(403);
  });
});

describe('кого отметка не держит', () => {
  const setActive = (userId, active) => query('UPDATE users SET is_active = $2 WHERE id = $1', [userId, active]);
  const operatorScript = (email, active) => {
    const script = runScript(resolve(SCRIPTS, 'set-user-active.js'), [`--email=${email}`, `--active=${active}`, '--yes'], {
      env: { ...process.env },
    });
    expect(script.status).toBe(0);
  };

  test.each([
    ['его не блокировали', async () => {}],
    ['заблокирован и разблокирован', async ({ id }) => {
      await moderator('block', id);
      await moderator('unblock', id);
    }],
    ['заблокирован, потом включён прямо в базе', async ({ id }) => {
      await moderator('block', id);
      await setActive(id, true);
    }],
    ['разблокирован, потом выключен прямо в базе', async ({ id }) => {
      await moderator('block', id);
      await moderator('unblock', id);
      await setActive(id, false);
    }],
    ['выключен прямо в базе, в журнале пусто', async ({ id }) => {
      await setActive(id, false);
    }],
    ['выключен скриптом оператора', async ({ email }) => {
      operatorScript(email, false);
    }],
    ['заблокирован, включён и снова выключен скриптом оператора', async ({ id, email }) => {
      await moderator('block', id);
      operatorScript(email, true);
      operatorScript(email, false);
    }],
  ])('%s — отметки нет, новая учётка открывается', async (_name, prepare) => {
    const own = await person({ provider: 'google', providerId: 'g-1', email: 'ivan@example.by' });
    await prepare(own);
    await deleteBySupport(own.id);

    expect(await blockMarks()).toEqual([]);
    expect((await signIn('google', { id: 'g-1', email: 'ivan@example.by' })).status).toBe(200);
  });

  test('почта заблокированного не подтверждена: её настоящий хозяин подтверждает свою', async () => {
    await blockedAndDeleted({ email: 'owner@example.by', verified: false });
    expect(await blockMarks()).toEqual([]);

    const owner = await registered('owner@example.by');
    expect((await enterCode(owner.token, owner.code)).status).toBe(200);
  });

  test('прежняя подтверждённая учётка того же ящика: вход по паролю и привязка своего Google — как раньше', async () => {
    const other = await person({ email: 'ivan+2@example.by' });
    await blockedAndDeleted({ email: 'ivan@example.by' });
    // Якорь: ящик действительно отмечен.
    expect((await signIn('yandex', { id: '7', email: 'ivan@example.by' })).status).toBe(403);

    const byPassword = await request(app).post('/api/v1/auth/login').send({ email: 'ivan+2@example.by', password: PASSWORD });
    expect(byPassword.status).toBe(200);
    // Первый вход привязывает Google, второй — обычный.
    for (let time = 0; time < 2; time += 1) {
      const byGoogle = await signIn('google', { id: 'g-2', email: 'ivan+2@example.by' });
      expect(byGoogle.status).toBe(200);
      expect(byGoogle.body.data.user.id).toBe(other.id);
    }
  });

  test('прежняя учётка Google стоит на другой почте: вход проходит, хотя нынешний ящик Google отмечен', async () => {
    const early = await signIn('google', { id: 'g-2', email: 'own@example.by', confirmed: false });
    await blockedAndDeleted({ email: 'ivan@example.by' });

    const later = await signIn('google', { id: 'g-2', email: 'ivan@example.by', confirmed: true });

    expect(later.status).toBe(200);
    expect(later.body.data.user.id).toBe(early.body.data.user.id);
  });

  test('отметка по ошибке: оператор находит учётку по причине блокировки и снимает — человек возвращается, соседу отказ', async () => {
    const ivan = await blockedAndDeleted({ provider: 'google', providerId: 'g-1', email: 'ivan@example.by' });
    // Вторая учётка того же ящика оставила такую же отметку почты.
    const twin = await blockedAndDeleted({ email: 'ivan+2@example.by' });
    const petr = await blockedAndDeleted({ email: 'petr@example.by' });

    // Порядок — из комментария модуля, слово в слово.
    const { rows } = await query(
      `SELECT entity_id, created_at, new_data ->> 'reason' FROM audit_log
        WHERE action = 'user_block'
          AND entity_id IN (SELECT user_id FROM blocked_person_marks)`,
    );
    expect(rows.map((found) => found.entity_id).sort()).toEqual([ivan.id, twin.id, petr.id].sort());
    expect(rows.map((found) => found['?column?'])).toEqual(['Спам', 'Спам', 'Спам']);
    await query(
      `DELETE FROM blocked_person_marks
        WHERE mark IN (SELECT mark FROM blocked_person_marks
                        WHERE user_id = $1)`,
      [ivan.id],
    );

    expect((await signIn('google', { id: 'g-1', email: 'ivan@example.by' })).status).toBe(200);
    expect((await signIn('google', { id: 'g-5', email: 'petr@example.by' })).status).toBe(403);
  });
});

describe('удаление учётки от отметки не зависит; без ключа и без миграции 045 — как раньше', () => {
  const ERASED = { email: null, oauth_provider_id: null, name: 'Гость', is_active: false };

  /** Заблокированный удалён целиком и возвращается — и через Google, и по почте с кодом. */
  const comesBack = async () => {
    const byGoogle = await blockedAndDeleted({ provider: 'google', providerId: 'g-1', email: 'ivan@example.by' });
    const byMail = await blockedAndDeleted({ email: 'petr@example.by' });
    expect(await accountRow(byGoogle.id)).toMatchObject(ERASED);
    expect(await accountRow(byMail.id)).toMatchObject(ERASED);

    expect((await signIn('google', { id: 'g-1', email: 'ivan@example.by' })).status).toBe(200);
    const back = await registered('petr@example.by');
    expect((await enterCode(back.token, back.code)).status).toBe(200);
  };

  test.each([['не задан', ''], ['короче 32 знаков', 'короткий-секрет']])(
    'ключ %s: к таблице не обращаются, человек возвращается',
    async (_name, secret) => {
      process.env.REVIEW_AUTHOR_SECRET = secret;
      const log = serverLog();
      await withoutTable(comesBack);
      expect(log.filter((line) => ABOUT_MARKS.test(line))).toEqual([]);
    },
  );

  test('миграции 045 нет: учётка удалена целиком, человек возвращается, в журнале — почему', async () => {
    const log = serverLog();
    await withoutTable(comesBack);
    expect(log.some((line) => line.includes('no mark of the blocked person left — migration 045 is not applied'))).toBe(true);
    expect(log.some((line) => line.includes('marks of blocked people not looked up — migration 045 is not applied'))).toBe(true);
  });

  test('миграции 045 нет, удаляют незаблокированного: строки об ошибке нет', async () => {
    const own = await person({ email: 'ivan@example.by' });
    const log = serverLog();
    await withoutTable(() => deleteBySupport(own.id));
    expect(await accountRow(own.id)).toMatchObject(ERASED);
    expect(log.filter((line) => ABOUT_MARKS.test(line))).toEqual([]);
  });

  test('отметка не записалась: учётка удалена целиком, отпечаток у отзыва остался', async () => {
    const own = await person({ email: 'ivan@example.by' });
    const { establishment } = await createPartnerWithEstablishment('active');
    await request(app).post('/api/v1/reviews').set('Authorization', `Bearer ${own.token}`)
      .send({ establishmentId: establishment.id, rating: 1, content: 'Холодный суп' }).expect(201);
    await moderator('block', own.id);

    await withRefusingTable(() => deleteBySupport(own.id));

    expect(await accountRow(own.id)).toMatchObject(ERASED);
    expect(await blockMarks()).toEqual([]);
    expect(await countOf('review_author_marks')).toBe(1);
  });

  test('отметка зависит от ключа: с другим ключом она ничего не значит', async () => {
    await blockedAndDeleted({ provider: 'google', providerId: 'g-1', email: 'ivan@example.by' });

    process.env.REVIEW_AUTHOR_SECRET = OTHER_SECRET;
    expect((await signIn('google', { id: 'g-1', email: 'ivan@example.by' })).status).toBe(200);
  });
});

describe('отметка не называет человека', () => {
  test('в таблице — 32 байта и номер удалённой учётки; у номера Google и почты отметки разные', async () => {
    const own = await blockedAndDeleted({ provider: 'google', providerId: 'g-1', email: 'ivan@example.by' });

    const { rows: columns } = await query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'blocked_person_marks' ORDER BY 1",
    );
    expect(columns.map((column) => column.column_name)).toEqual(['mark', 'user_id']);
    const rows = await blockMarks();
    expect(rows).toHaveLength(2);
    expect(rows.every(({ mark, user_id: userId }) => mark.length === 32 && userId === own.id)).toBe(true);
    expect(new Set(rows.map(({ mark }) => mark.toString('hex'))).size).toBe(2);
  });

  test('в журнал сервера не попадают ни почта, ни номер Google удалённой учётки, ни отметка, ни ключ — и при сбое, и при отказе', async () => {
    const account = { id: 'google-number-777', email: 'ivan-logs@example.by' };
    // Начало отметки: целиком её в тексте ошибки не бывает — база обрезает длинные значения.
    const made = blockMarksOf(SECRET, {
      auth_method: 'google', oauth_provider_id: account.id, email: account.email, email_verified: true,
    }).map((mark) => mark.toString('hex').slice(0, 16));
    const identity = { provider: 'google', providerId: account.id, email: account.email };
    const own = await person(identity);
    await moderator('block', own.id);

    const log = serverLog();
    const client = await getClient();
    try {
      // Сбой записи — откачен, затем то же удаление проходит.
      await withRefusingTable(async () => {
        await client.query('BEGIN');
        await anonymiseAccount(client, await lockAccount(client, own.id), { label: 'test' });
        await client.query('ROLLBACK');
      });
    } finally {
      client.release();
    }
    await deleteBySupport(own.id);
    await register(account.email).expect(201);
    const back = (await query('SELECT u.id, c.code FROM users u JOIN email_verification_codes c ON c.user_id = u.id WHERE u.email = $1',
      [account.email])).rows[0];
    const { body } = await request(app).post('/api/v1/auth/login').send({ email: account.email, password: PASSWORD });
    expect((await enterCode(body.data.accessToken, back.code)).status).toBe(403);
    expect((await signIn('google', { id: 'another-number', email: account.email })).status).toBe(403);

    // Якоря: строки о сбое, об отказе на коде и об отказе входа действительно написаны.
    for (const anchor of ['no mark of the blocked person left', 'Email not verified', 'OAuth login refused']) {
      expect(log.some((line) => line.includes(anchor))).toBe(true);
    }
    for (const secret of ['ivan-logs', 'google-number-777', SECRET, ...made]) {
      expect(log.filter((line) => line.includes(secret))).toEqual([]);
    }
  });
});
