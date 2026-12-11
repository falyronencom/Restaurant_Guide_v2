/* eslint-env jest */
/* eslint comma-dangle: 0 */
/**
 * Удаление учётки оператором по заявке в поддержку — scripts/delete-account.js
 * (бриф В1, 18.10.2026). Страница «Как удалить учётку» обещает удаление и
 * человеку без приложения; телефонную учётку на сайте не удалить — вход там
 * только по почте; отключённую учётку приложение не удаляет («напишите в
 * поддержку»).
 *
 * Скрипт запускается как есть, отдельным процессом на базе теста: процесс
 * наследует DB_*, флага --production здесь нет и быть не должно. Само
 * удаление — то же, что из приложения (anonymiseAccount; что уходит и что
 * остаётся, проверяет delete-own-account.test.js). Здесь — чем путь оператора
 * отличается: запись журнала без автора, с именем скрипта; отключённая учётка
 * удаляется; заведению — уведомление тем же текстом, без пуша; фото — задачей
 * для сервера (без таблицы задач скрипт отказывает), облако скрипт не зовёт;
 * вывод — без почты и имени. И
 * отказы: владелец карточек, учётки панели и служебные, нет такой учётки; то
 * же, если это случилось, пока скрипт ждал блокировку строки.
 *
 * Ожидаемые тексты — литералами: оператор читает вывод, заведение —
 * уведомление.
 *
 * На старом коде (до В1) каждый тест здесь красный: скрипта не было.
 */

import { spawn } from 'child_process';
import { runScript } from '../utils/runScript.js';
import { randomUUID } from 'crypto';
import { jest } from '@jest/globals';
import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import request from 'supertest';
import app from '../../server.js';
import { invalidateAccountStatus } from '../../services/accountStatus.js';
import { blockUser } from '../../services/adminUserService.js';
import { clearAllData, getClient, query } from '../utils/database.js';
import { createUserAndGetTokens } from '../utils/auth.js';
import {
  createAdminAndGetToken,
  createPartnerWithEstablishment,
  createTestReview,
  createViewerAndGetToken,
} from '../utils/adminTestHelpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, '../../../scripts/delete-account.js');
const MIGRATION_040 = resolve(HERE, '../../../migrations/040_avatar_deletions.sql');
const AUTH = '/api/v1/auth';
const ACTOR = 'operator_script:delete-account';

// Every test starts the script as a process (a server import, a database
// connection); a race also waits for its lock. 10 s was close.
jest.setTimeout(30000);

/** Скрипт до конца, с ответом на вопрос «yes» в input, если он задан. */
const run = (args, { input } = {}) => runScript(SCRIPT, args, {
  env: { ...process.env },
  input,
});

/** Скрипт в фоне — для гонки: тест держит строку учётки, пока скрипт ждёт. */
const start = (args) => new Promise((resolveExit) => {
  const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (status) => resolveExit({ status, stdout, stderr }));
});

/** Человек с почтой и паролем, с живым сеансом. */
const person = async ({ name = 'Анна Заявкина', phone = null } = {}) => {
  const email = `request-${randomUUID()}@test.com`;
  const created = await createUserAndGetTokens({
    email, phone, password: 'Person123!@#', name, role: 'user', authMethod: 'email',
  });
  return { ...created, email, id: created.user.id };
};

const userRow = async (id) => (await query(
  `SELECT email, phone, password_hash, name, avatar_url, is_active
   FROM users WHERE id = $1`,
  [id],
)).rows[0];

const deletionEntries = async (userId) => (await query(
  `SELECT user_id, old_data, new_data FROM audit_log
   WHERE entity_type = 'user' AND entity_id = $1 AND action = 'user_delete_account'`,
  [userId],
)).rows;

/**
 * Бронь на день и время литералами — фиксированные строки теста, не ввод:
 * день в уведомлении сверяется буквально.
 */
const addBookingAt = async (establishmentId, userId, status, dateSql, timeSql) => {
  const { rows } = await query(
    `INSERT INTO bookings (
       establishment_id, user_id, booking_date, booking_time, guest_count,
       comment, contact_phone, status, expires_at
     )
     VALUES ($1, $2, ${dateSql}, ${timeSql}, 2, 'Окно', '+375291112233', $3,
             (NOW() AT TIME ZONE 'UTC') + interval '2 hours')
     RETURNING id`,
    [establishmentId, userId, status],
  );
  return rows[0].id;
};

/** Ждать, пока скрипт встанет в очередь за блокировкой строки учётки. */
const waitForLockWaiters = async (expected) => {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows[0].n >= expected) return;
    await new Promise((resolveWait) => { setTimeout(resolveWait, 20); });
  }
  throw new Error(`в очереди за блокировкой нет ${expected} запросов`);
};

/**
 * Держать строку учётки, пока скрипт не встанет за ней; тогда сделать change
 * в той же транзакции и отпустить. Возвращает итог скрипта.
 */
const raceWith = async (userId, args, change) => {
  const holder = await getClient();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const script = start(args);
    try {
      await waitForLockWaiters(1);
      await change(holder);
      await holder.query('COMMIT');
    } catch (error) {
      await holder.query('ROLLBACK');
      throw error;
    }
    return await script;
  } finally {
    holder.release();
  }
};

beforeEach(async () => {
  await clearAllData();
});

afterAll(async () => {
  await clearAllData();
});

describe('scripts/delete-account.js — удаление по заявке', () => {
  test('по почте: учётка обезличена, отзыв остался, запись журнала без автора — с именем скрипта', async () => {
    const p = await person();
    const { establishment } = await createPartnerWithEstablishment('active');
    await createTestReview(p.id, establishment.id, { rating: 4, content: 'Хорошо посидели' });

    // Почта — в другом регистре: оператор пишет её, как прочёл в письме.
    const result = run([`--email=${p.email.toUpperCase()}`, '--yes']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Account ${p.id}: role user, sign-in email, active, registered `);
    expect(result.stdout).toContain(
      `✅ Account ${p.id} deleted: 1 review(s) kept under «Гость», `
      + '0 hidden or deleted review text(s) erased, '
      + '0 booking(s) ahead cancelled (0 establishment notice(s), no push), '
      + '0 favourite(s) removed, 0 unfinished card(s) deleted; every session ended.',
    );
    expect(result.stdout).toContain('A server process may let an old access token through for up to 10 seconds.');
    expect(await userRow(p.id)).toEqual({
      email: null, phone: null, password_hash: null, name: 'Гость', avatar_url: null, is_active: false,
    });
    expect(await deletionEntries(p.id)).toEqual([{
      user_id: null,
      old_data: { role: 'user', auth_method: 'email' },
      new_data: {
        reviews_kept: 1,
        review_texts_erased: 0,
        bookings_cancelled: 0,
        favorites_removed: 0,
        drafts_deleted: 0,
        access_tokens_revoked: true,
        actor: ACTOR,
      },
    }]);
    const review = await query('SELECT rating, content FROM reviews WHERE user_id = $1', [p.id]);
    expect(review.rows).toEqual([{ rating: 4, content: 'Хорошо посидели' }]);
  });

  // Отпечаток автора рядом с отзывом (services/reviewAuthorMarks.js): секрет —
  // на сервере, а скрипт идёт с машины оператора; без секрета он говорит, что
  // вернувшийся сможет написать отзыв снова.
  test.each([
    ['секрета нет — отпечатка нет, и скрипт говорит об этом до удаления', '', 0],
    ['секрет есть — отпечаток оставлен', 'test-only-review-author-secret-0123456789', 1],
  ])('отзыв удалённой учётки: %s', async (_name, secret, marks) => {
    const p = await person();
    await query('UPDATE users SET email_verified = TRUE WHERE id = $1', [p.id]);
    const { establishment } = await createPartnerWithEstablishment('active');
    await createTestReview(p.id, establishment.id, { rating: 4, content: 'Хорошо посидели' });

    const result = runScript(SCRIPT, [`--email=${p.email}`, '--yes'], {
      env: { ...process.env, REVIEW_AUTHOR_SECRET: secret },
    });

    expect(result.status).toBe(0);
    const warnedAt = result.stdout.indexOf('No mark of the author will be left beside the reviews');
    expect(warnedAt !== -1).toBe(marks === 0);
    expect(warnedAt).toBeLessThan(result.stdout.indexOf('This cannot be undone.'));
    expect(result.stdout).not.toContain('No mark of the author was left');
    expect((await query('SELECT COUNT(*)::int AS n FROM review_author_marks')).rows[0].n).toBe(marks);
  });

  test('отпечаток не записался — учётка удалена, и скрипт об этом говорит', async () => {
    const p = await person();
    await query('UPDATE users SET email_verified = TRUE WHERE id = $1', [p.id]);
    const { establishment } = await createPartnerWithEstablishment('active');
    await createTestReview(p.id, establishment.id, { rating: 4, content: 'Хорошо посидели' });
    await query('ALTER TABLE review_author_marks ADD CONSTRAINT refuse_all CHECK (false) NOT VALID');
    let result;
    try {
      result = runScript(SCRIPT, [`--email=${p.email}`, '--yes'], {
        env: { ...process.env, REVIEW_AUTHOR_SECRET: 'test-only-review-author-secret-0123456789' },
      });
    } finally {
      await query('ALTER TABLE review_author_marks DROP CONSTRAINT refuse_all');
    }

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('No mark of the author was left beside the reviews');
    expect((await userRow(p.id)).is_active).toBe(false);
  });

  // Заблокированный модератором (services/blockedPersonMarks.js): просьба удалить
  // учётку может быть способом вернуться с новой. Скрипт говорит, вернётся ли
  // человек, до вопроса «yes»; что отметка действует — blocked-person-return.test.js.
  describe('учётка, заблокированная модератором', () => {
    const SECRET = 'test-only-review-author-secret-0123456789';
    const BLOCKED = 'A MODERATOR BLOCKED THIS ACCOUNT and has not unblocked it. Once it is deleted, the person';
    const unmarked = (why) =>
      `CAN come back with a new account, the same e-mail, Google or Yandex: no mark of them will be left (${why}).`;
    const marked = (by) => `CANNOT come back with the same ${by}: a mark of them will be left.`;
    const NOT_CONFIRM = 'By e-mail they can register again, but not confirm it: no reviews.';
    const SAME_SECRET = 'It holds while the server has the same REVIEW_AUTHOR_SECRET as here.';

    const blockedPerson = async ({ confirmed = true, google = false } = {}) => {
      const p = await person();
      await query('UPDATE users SET email_verified = $2 WHERE id = $1', [p.id, confirmed]);
      if (google) {
        await query("UPDATE users SET auth_method = 'google', oauth_provider_id = 'g-1' WHERE id = $1", [p.id]);
      }
      const admin = await createAdminAndGetToken();
      await blockUser(p.id, 'Спам', admin.user.id);
      return p;
    };
    const marksLeft = async () => (await query('SELECT COUNT(*)::int AS n FROM blocked_person_marks')).rows[0].n;
    const runWith = (secret, args, options = {}) => runScript(SCRIPT, args, {
      env: { ...process.env, REVIEW_AUTHOR_SECRET: secret }, ...options,
    });

    // [случай, ключ, учётка, слова скрипта до «This cannot be undone», отметок осталось]
    test.each([
      ['ключа нет — вернётся', '', {}, unmarked('REVIEW_AUTHOR_SECRET is not set here, or is too short'), 0],
      ['ключ есть — не вернётся', SECRET, {}, `${marked('e-mail')} ${NOT_CONFIRM} ${SAME_SECRET}`, 1],
      ['ключ есть, вход через Google — не вернётся ни так, ни по почте', SECRET, { google: true },
        `${marked('Google or e-mail')} ${NOT_CONFIRM} ${SAME_SECRET}`, 2],
      ['ключ есть, но почта у Google не подтверждена — о почте скрипт не обещает', SECRET, { google: true, confirmed: false },
        `${marked('Google')} ${SAME_SECRET}`, 1],
      ['ключ есть, но узнать человека не по чему — вернётся', SECRET, { confirmed: false },
        unmarked('the account has no confirmed e-mail, Google or Yandex to know them by'), 0],
    ])('%s', async (_name, secret, account, line, marks) => {
      const p = await blockedPerson(account);

      const result = runWith(secret, [`--email=${p.email}`, '--yes']);

      expect(result.status).toBe(0);
      const said = result.stdout.replace(/\s+/g, ' ');
      expect(said).toContain(`⚠️ ${BLOCKED} ${line}`);
      expect(said.indexOf(line)).toBeLessThan(said.indexOf('This cannot be undone.'));
      expect(said.includes('A mark of the blocked person is left: the block outlives the account.')).toBe(marks > 0);
      expect(said).not.toContain('No mark of the blocked person was left');
      expect(await marksLeft()).toBe(marks);
      expect((await userRow(p.id)).email).toBeNull();
    });

    test('миграции 045 нет — вернётся', async () => {
      const p = await blockedPerson();
      await query('ALTER TABLE blocked_person_marks RENAME TO blocked_person_marks_away');
      let result;
      try {
        result = runWith(SECRET, [`--email=${p.email}`, '--yes']);
      } finally {
        await query('ALTER TABLE blocked_person_marks_away RENAME TO blocked_person_marks');
      }

      expect(result.status).toBe(0);
      expect(result.stdout.replace(/\s+/g, ' ')).toContain(unmarked('migration 045 is not applied in the target'));
      expect((await userRow(p.id)).email).toBeNull();
    });

    test('предупреждение стоит до вопроса: ответил «no» — учётка цела', async () => {
      const p = await blockedPerson();

      const result = runWith('', [`--email=${p.email}`], { input: 'no\n' });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(BLOCKED);
      expect(result.stdout.indexOf(BLOCKED)).toBeLessThan(result.stdout.indexOf('Type "yes" to continue'));
      expect((await userRow(p.id)).email).toBe(p.email);
    });

    test('отметка не записалась — учётка удалена, и скрипт говорит, что человек может вернуться', async () => {
      const p = await blockedPerson();
      await query('ALTER TABLE blocked_person_marks ADD CONSTRAINT refuse_all CHECK (false) NOT VALID');
      let result;
      try {
        result = runWith(SECRET, [`--email=${p.email}`, '--yes']);
      } finally {
        await query('ALTER TABLE blocked_person_marks DROP CONSTRAINT refuse_all');
      }

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('No mark of the blocked person was left: they can come back with a new account.');
      expect((await userRow(p.id)).email).toBeNull();
    });

    test.each([
      ['не заблокированная', async () => {}],
      ['выключенная не модератором', async (p) => {
        await query('UPDATE users SET is_active = FALSE WHERE id = $1', [p.id]);
      }],
    ])('%s учётка — предупреждения нет', async (_name, prepare) => {
      const p = await person();
      await prepare(p);

      const result = runWith(SECRET, [`--email=${p.email}`, '--yes']);

      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('MODERATOR BLOCKED');
      expect(result.stdout).not.toContain('of the blocked person');
    });
  });

  test('вывод не называет человека: ни почты, ни имени, ни телефона', async () => {
    const p = await person({ name: 'Анна Заявкина', phone: '+375297654321' });

    const result = run([`--email=${p.email}`, '--yes']);

    expect(result.status).toBe(0);
    const output = result.stdout + result.stderr;
    expect(output).not.toContain(p.email);
    expect(output).not.toContain('Анна');
    expect(output).not.toContain('7654321');
  });

  test('прежний сеанс закрыт: refresh-токен — 401, access-токен — 401, когда сервер перечитал учётку', async () => {
    const p = await person();

    expect(run([`--email=${p.email}`, '--yes']).status).toBe(0);

    await request(app).post(`${AUTH}/refresh`).send({ refreshToken: p.refreshToken }).expect(401);
    // Кэш статуса сервера скрипт сбросить не может (он другой процесс и
    // говорит это); тест сбрасывает его сам — стоит за эти 10 с.
    invalidateAccountStatus(p.id);
    await request(app).get(`${AUTH}/me`).set('Authorization', `Bearer ${p.accessToken}`).expect(401);
  });

  test('по телефону, записанному как его пишут люди', async () => {
    const p = await person({ phone: '+375291234567' });

    const result = run(['--phone=+375 (29) 123-45-67', '--yes']);

    expect(result.status).toBe(0);
    expect(await userRow(p.id)).toMatchObject({ email: null, phone: null, name: 'Гость', is_active: false });
  });

  test('отключённую учётку тоже удаляет; отзыв, скрытый блоком, остаётся скрытым', async () => {
    const p = await person();
    const { establishment } = await createPartnerWithEstablishment('active');
    const review = await createTestReview(p.id, establishment.id, { content: 'Скрыт блоком', is_visible: false });
    await query('UPDATE users SET is_active = FALSE WHERE id = $1', [p.id]);

    const result = run([`--email=${p.email}`, '--yes']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Account ${p.id}: role user, sign-in email, switched off, registered `);
    expect(await userRow(p.id)).toMatchObject({ email: null, name: 'Гость', is_active: false });
    expect(await deletionEntries(p.id)).toHaveLength(1);
    const kept = await query('SELECT is_visible, is_deleted FROM reviews WHERE id = $1', [review.id]);
    expect(kept.rows).toEqual([{ is_visible: false, is_deleted: false }]);
  });

  test('бронь впереди отменена; заведению — уведомление тем же текстом, что при отмене гостем', async () => {
    const p = await person();
    const { partner, establishment } = await createPartnerWithEstablishment('active');
    const ahead = await addBookingAt(establishment.id, p.id, 'confirmed', "'2030-03-15'::date", "'19:00'::time");
    const past = await addBookingAt(establishment.id, p.id, 'completed', "'2020-03-15'::date", "'19:00'::time");

    const result = run([`--email=${p.email}`, '--yes']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('1 booking(s) ahead cancelled (1 establishment notice(s), no push)');
    const bookings = await query(
      'SELECT id, status, contact_phone, comment, guest_count FROM bookings WHERE id = ANY($1::uuid[]) ORDER BY booking_date',
      [[ahead, past]],
    );
    expect(bookings.rows).toEqual([
      { id: past, status: 'completed', contact_phone: '', comment: null, guest_count: 2 },
      { id: ahead, status: 'cancelled', contact_phone: '', comment: null, guest_count: 2 },
    ]);
    const notices = await query(
      'SELECT type, title, message, establishment_id FROM notifications WHERE user_id = $1',
      [partner.user.id],
    );
    expect(notices.rows).toEqual([{
      type: 'booking_cancelled',
      title: 'Бронь отменена',
      message: 'Бронь на «Test Establishment» (15 марта 19:00) отменена гостем',
      establishment_id: establishment.id,
    }]);
  });

  test('черновик уходит вместе с учёткой; запись журнала карточки — тоже без автора', async () => {
    const { partner, establishment: draft } = await createPartnerWithEstablishment('draft');

    const result = run([`--email=${partner.user.email}`, '--yes']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`✅ Account ${partner.user.id} deleted: `);
    expect(result.stdout).toContain('1 unfinished card(s) deleted');
    const journal = await query(
      `SELECT entity_id, user_id, old_data, new_data FROM audit_log WHERE action = 'partner_delete_establishment'`,
    );
    expect(journal.rows).toEqual([{
      entity_id: draft.id,
      user_id: null,
      old_data: { name: 'Test Establishment', city: 'Минск', status: 'draft' },
      new_data: { actor: ACTOR },
    }]);
  });

  test('фото: задача для сервера в той же транзакции, ручного шага нет, облако скрипт не зовёт', async () => {
    const p = await person();
    await query('UPDATE users SET avatar_url = $2 WHERE id = $1', [
      p.id, `https://res.cloudinary.com/test/image/upload/v1/avatars/${p.id}/face.jpg`,
    ]);

    const result = run([`--email=${p.email}`, '--yes']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `   The pictures in avatars/${p.id}/ are queued: the server removes them from the cloud.`,
    );
    expect(result.stdout).not.toContain('Cloudinary console');
    const tasks = await query('SELECT status, attempts FROM avatar_deletions WHERE user_id = $1', [p.id]);
    expect(tasks.rows).toEqual([{ status: 'pending', attempts: 0 }]);
    expect((await userRow(p.id)).avatar_url).toBeNull();
  });

  test('скрипт и уведомления не задваивает: на бронь одно, задача одна', async () => {
    const p = await person();
    const { partner, establishment } = await createPartnerWithEstablishment('active');
    await addBookingAt(establishment.id, p.id, 'confirmed', "'2030-03-15'::date", "'19:00'::time");
    await addBookingAt(establishment.id, p.id, 'confirmed', "'2030-03-16'::date", "'19:00'::time");

    const result = run([`--email=${p.email}`, '--yes']);

    expect(result.status).toBe(0);
    const notices = await query(
      `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND type = 'booking_cancelled'`,
      [partner.user.id],
    );
    expect(notices.rows[0].n).toBe(2);
    const tasks = await query('SELECT count(*)::int AS n FROM avatar_deletions WHERE user_id = $1', [p.id]);
    expect(tasks.rows[0].n).toBe(1);
  });

  // Таблицу задач снимает сам тест и возвращает в `finally`. Убитый между ними
  // прогон оставит её снятой, и следующий упадёт на общем TRUNCATE
  // (testTables.js): вернуть можно, применив migrations/040_avatar_deletions.sql.
  // Изолированный раннер собирает свою базу заново.
  const withoutTaskTable = async (body) => {
    await query('DROP TABLE avatar_deletions');
    try {
      await body();
    } finally {
      await query(readFileSync(MIGRATION_040, 'utf8'));
    }
  };

  test('без таблицы задач: скрипт отказывает, учётная запись цела — фото не остаётся в облаке молча', async () => {
    // До 11.2026 скрипт спрашивал, есть ли таблица (окно до миграции 040), без неё
    // удалял учётную запись и советовал оператору удалить файл руками в консоли
    // облака. Миграция на проде, снимок схемы её несёт: задача — часть удаления.
    const p = await person();
    const link = `https://res.cloudinary.com/test/image/upload/v1/avatars/${p.id}/face.jpg`;
    await query('UPDATE users SET avatar_url = $2 WHERE id = $1', [p.id, link]);

    await withoutTaskTable(async () => {
      const result = run([`--email=${p.email}`, '--yes']);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('❌ Failed:');
      expect(result.stdout).not.toContain(`✅ Account ${p.id} deleted`);
      expect(await userRow(p.id)).toMatchObject({ email: p.email, avatar_url: link, is_active: true });
    });

    // Сцена: с таблицей тот же запуск удаляет.
    expect(run([`--email=${p.email}`, '--yes']).status).toBe(0);
    expect((await userRow(p.id)).is_active).toBe(false);
  });

  test('почта на yandex.by: учётка записана входом как yandex.ru — найдена и удалена', async () => {
    // Регистрация и вход сводят домены Яндекса к yandex.ru (normalizeEmail);
    // человек пишет в поддержку с того адреса, который помнит (Phase 3.5, линза).
    const local = `ivan-${randomUUID()}`;
    const created = await createUserAndGetTokens({
      email: `${local}@yandex.ru`, phone: null, password: 'Person123!@#', name: 'Иван', role: 'user', authMethod: 'email',
    });

    const result = run([`--email=${local.toUpperCase()}@Yandex.BY`, '--yes']);

    expect(result.status).toBe(0);
    expect(await userRow(created.user.id)).toMatchObject({ email: null, name: 'Гость', is_active: false });
  });

  test('учётка, записанная до того, как вход стал приводить адреса к одному виду, — найдена по адресу как есть', async () => {
    const p = await person();
    const local = `ivan-${randomUUID()}`;
    await query('UPDATE users SET email = $2 WHERE id = $1', [p.id, `${local}@yandex.by`]);

    const result = run([`--email=${local}@yandex.by`, '--yes']);

    expect(result.status).toBe(0);
    expect((await userRow(p.id)).email).toBeNull();
  });

  test('почта в строке записана с заглавными — найдена без учёта регистра', async () => {
    const p = await person();
    const stored = p.email.replace(/^request-/, 'Request-').replace('@test.com', '@Test.com');
    await query('UPDATE users SET email = $2 WHERE id = $1', [p.id, stored]);

    const result = run([`--email=${p.email}`, '--yes']);

    expect(result.status).toBe(0);
    expect((await userRow(p.id)).email).toBeNull();
  });

  test('строка учётки говорит, подтверждены ли почта и телефон', async () => {
    // Телефон не подтверждается никогда: звонок на номер подтверждает
    // номер, а не учётку, — оператор должен это видеть (Phase 3.5).
    const p = await person({ phone: '+375291112244' });
    await query('UPDATE users SET email_verified = TRUE WHERE id = $1', [p.id]);

    const result = run([`--email=${p.email}`, '--yes']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`Account ${p.id}: role user, sign-in email, active, registered \\d{4}-\\d{2}-\\d{2}; `
      + 'e-mail verified: yes, phone verified: no'));
  });

  test('без --yes: «no» — ничего не записано; «yes» — удалена', async () => {
    const p = await person();

    const declined = run([`--email=${p.email}`], { input: 'no\n' });
    expect(declined.status).toBe(1);
    expect(declined.stdout).toContain('Aborted — nothing was written.');
    expect((await userRow(p.id)).email).toBe(p.email);
    expect(await deletionEntries(p.id)).toHaveLength(0);

    const accepted = run([`--email=${p.email}`], { input: 'yes\n' });
    expect(accepted.status).toBe(0);
    expect((await userRow(p.id)).email).toBeNull();
  });
});

describe('scripts/delete-account.js — отказы', () => {
  test.each(['active', 'pending', 'suspended'])(
    'владелец карточки в статусе %s — отказ, ничего не записано',
    async (status) => {
      const { partner, establishment } = await createPartnerWithEstablishment(status);

      const result = run([`--email=${partner.user.email}`, '--yes']);

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        '❌ Refusing: the account holds establishment cards. Pass them to another holder first, then run the script again.',
      );
      expect(await userRow(partner.user.id)).toMatchObject({ email: partner.user.email, is_active: true });
      expect((await query('SELECT id FROM establishments WHERE id = $1', [establishment.id])).rows).toHaveLength(1);
      expect(await deletionEntries(partner.user.id)).toHaveLength(0);
    },
  );

  test('учётка панели — отказ', async () => {
    const viewer = await createViewerAndGetToken();

    const result = run([`--email=${viewer.user.email}`, '--yes']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      '❌ Refusing: a panel or service account — its access is the operator\'s. Switch it off with set-user-active.js.',
    );
    expect((await userRow(viewer.user.id)).is_active).toBe(true);
  });

  test('служебная учётка — отказ', async () => {
    const p = await person();
    await query('UPDATE users SET is_service_account = TRUE WHERE id = $1', [p.id]);

    const result = run([`--email=${p.email}`, '--yes']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('❌ Refusing: a panel or service account');
    expect((await userRow(p.id)).email).toBe(p.email);
  });

  test('нет такой учётки; удалённую второй раз не найти — ничего не записано', async () => {
    const p = await person();
    expect(run([`--email=${p.email}`, '--yes']).status).toBe(0);

    const again = run([`--email=${p.email}`, '--yes']);

    expect(again.status).toBe(1);
    // The target comes before the search: the operator sees where it looked.
    expect(again.stdout).toMatch(/^Target: local \S+/m);
    expect(again.stderr).toContain(
      '❌ No account with this e-mail (in its sign-in form or as written, letter case aside) in the target above. '
      + 'Check the address, the target, or try the other of --email / --phone. A deleted account keeps neither: '
      + 'if its holder deleted it, there is nothing to do.',
    );
    expect(await deletionEntries(p.id)).toHaveLength(1);
  });

  test('две учётки на один адрес в разном регистре — отказ, ничего не записано', async () => {
    // Уникальность email в базе различает регистр.
    const first = await person();
    const second = await person();
    await query('UPDATE users SET email = $2 WHERE id = $1', [second.id, first.email.toUpperCase()]);

    const result = run([`--email=${first.email}`, '--yes']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      '❌ 2 accounts answer to this e-mail (in different case or form) — nothing written; settle which one in the database first.',
    );
    expect((await userRow(first.id)).email).toBe(first.email);
    expect((await userRow(second.id)).email).toBe(first.email.toUpperCase());
  });

  test('отклонённая карточка, которая была в каталоге, держит учётку — отказ до вопроса «yes»', async () => {
    const { partner, establishment } = await createPartnerWithEstablishment('rejected');
    await query('UPDATE establishments SET published_at = NOW() WHERE id = $1', [establishment.id]);

    const result = run([`--email=${partner.user.email}`], { input: 'yes\n' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('❌ Refusing: the account holds establishment cards.');
    expect(result.stdout).not.toContain('Type "yes" to continue');
    expect(await userRow(partner.user.id)).toMatchObject({ email: partner.user.email, is_active: true });
  });

  test.each([
    ['ни почты, ни телефона', ['--yes'], 'exactly one of --email=<email> or --phone=<phone> is required'],
    ['и почта, и телефон', ['--email=a@test.com', '--phone=+375291234567', '--yes'],
      'exactly one of --email=<email> or --phone=<phone> is required'],
    ['почта без @', ['--email=nobody', '--yes'], '--email=<email> is not an e-mail address'],
    ['телефон не номер', ['--phone=375-29', '--yes'], '--phone=<phone> is not a phone number: +375XXXXXXXXX'],
    ['почта, которую вход не примет', ['--email=nobody@nowhere', '--yes'],
      '--email=<email> is not an address the sign-in would accept'],
  ])('%s — подсказка, база не тронута', async (_case, args, problem) => {
    const result = run(args);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`❌ ${problem}`);
  });

  test('флаг с опечаткой — отказ, а не поиск в другой базе; значение не печатается', async () => {
    // --prodution без отказа искал бы в локальной базе и ответил бы «нет
    // такой учётки» про учётку, которая есть на проде (Phase 3.5, линза).
    const p = await person();

    const typo = run([`--email=${p.email}`, '--prodution', '--yes']);
    const misnamed = run(['--emial=hidden-address@test.com', '--yes']);

    expect(typo.status).toBe(1);
    expect(typo.stderr).toContain('❌ unknown argument: --prodution');
    expect(typo.stdout).not.toContain('Target:');
    expect(misnamed.status).toBe(1);
    expect(misnamed.stderr).toContain('❌ unknown argument: --emial');
    expect(misnamed.stderr).not.toContain('hidden-address');
    expect((await userRow(p.id)).email).toBe(p.email);
  });
});

describe('scripts/delete-account.js — пока скрипт ждал строку учётки', () => {
  test('человек удалил учётку сам — скрипт ничего не пишет', async () => {
    const p = await person();

    const result = await raceWith(p.id, [`--email=${p.email}`, '--yes'], async (holder) => {
      await holder.query(
        `UPDATE users SET email = NULL, name = 'Гость', is_active = FALSE WHERE id = $1`,
        [p.id],
      );
      await holder.query(
        `INSERT INTO audit_log (user_id, action, entity_type, entity_id, new_data)
         VALUES ($1, 'user_delete_account', 'user', $1, '{}'::jsonb)`,
        [p.id],
      );
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Nothing written: the account was deleted meanwhile.');
    expect(await deletionEntries(p.id)).toEqual([{ user_id: p.id, old_data: null, new_data: {} }]);
  });

  test('учётку отметили служебной — отказ, ничего не записано', async () => {
    const p = await person();

    const result = await raceWith(p.id, [`--email=${p.email}`, '--yes'], async (holder) => {
      await holder.query('UPDATE users SET is_service_account = TRUE WHERE id = $1', [p.id]);
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      '❌ A panel or service account: its access is the operator\'s — switch it off with set-user-active.js.',
    );
    expect(await userRow(p.id)).toMatchObject({ email: p.email, is_active: true });
    expect(await deletionEntries(p.id)).toHaveLength(0);
  });

  test('у человека появилась карточка в каталоге — отказ, ничего не записано, черновик цел', async () => {
    const { partner, establishment: draft } = await createPartnerWithEstablishment('draft');

    const result = await raceWith(partner.user.id, [`--email=${partner.user.email}`, '--yes'], async (holder) => {
      await holder.query(`UPDATE establishments SET status = 'pending' WHERE id = $1`, [draft.id]);
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      '❌ The account holds establishment cards: pass them to another holder first — nothing written.',
    );
    expect(await userRow(partner.user.id)).toMatchObject({ email: partner.user.email, is_active: true });
    expect((await query('SELECT status FROM establishments WHERE id = $1', [draft.id])).rows)
      .toEqual([{ status: 'pending' }]);
    expect(await deletionEntries(partner.user.id)).toHaveLength(0);
    // Отказ внутри транзакции: задача на удаление фото не остаётся.
    const tasks = await query('SELECT count(*)::int AS n FROM avatar_deletions WHERE user_id = $1', [partner.user.id]);
    expect(tasks.rows[0].n).toBe(0);
  });
});
