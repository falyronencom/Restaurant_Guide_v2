/* eslint-env jest */
/**
 * Сохранение карточки удаляет только то, что партнёр убрал в этой форме, и не
 * возвращает то, что убрали в другом окне (V5; §2 директивы — договор сервера с
 * сайтом и приложением).
 *
 * Форма шлёт фото и файлы меню списком «так должно быть», и сервер удалял всё,
 * чего в списке нет. Форма, открытая раньше, о новых файлах не знала и стирала
 * их — файл меню вместе с распознанными блюдами и ценами, которые партнёр
 * поправил руками, — а убранное в другом окне возвращала, с новым платным
 * распознаванием. Теперь форма шлёт и второй список — файлы, про которые она
 * знает, что они лежат на сервере: `menu_photos_seen`, `interior_photos_seen`.
 * Правило — для каждой корзины отдельно; E — файлы карточки в базе, I —
 * присланный список, S — виденные:
 *
 *   есть в E и в S, нет в I      — удаляется: партнёр убрал его в этой форме
 *   есть в E, нет ни в S, ни в I — остаётся: форма его не видела
 *   есть в I, нет ни в E, ни в S — добавляется
 *   есть в I и в S, нет в E      — не возвращается, и отказа из-за него нет
 *   есть в E и в I               — не трогается
 *
 * Поля `…_seen` нет — всё как прежде: так шлют установленное приложение и
 * вкладка сайта, открытая до выкатки. Здесь же — обложка, предел фото меню (20,
 * по тому, что останется в карточке) и ответ на сохранение со списками.
 *
 * Сервер и база настоящие; облака на этих путях нет. Тексты отказов — литералы:
 * их читает партнёр.
 */

import { randomUUID } from 'crypto';
import request from 'supertest';
import app from '../../server.js';
import { clearAllData, query } from '../utils/database.js';
import { createTestEstablishment, createUserAndGetTokens } from '../utils/auth.js';

const CLOUD = 'https://res.cloudinary.com/test/image/upload';
const MENU_LIMIT = 'Можно добавить не больше 20 фото меню.';
const VENUE_LIMIT = 'Можно добавить не больше 30 фото интерьера.';

const BUCKETS = [
  { type: 'menu', list: 'menu_photos', seen: 'menu_photos_seen' },
  { type: 'interior', list: 'interior_photos', seen: 'interior_photos_seen' },
];

let partner;
let card;

// Партнёр один на весь файл, опубликованная карточка — своя у каждого теста:
// проверки читают базу по её id, и полная очистка между тестами не нужна.
beforeAll(async () => {
  await clearAllData();
  partner = await createUserAndGetTokens({
    email: 'unseen-files@test.com',
    password: 'Partner123!@#',
    name: 'Партнёр',
    role: 'partner',
  });
});

beforeEach(async () => {
  card = await createTestEstablishment(partner.user.id);
});

afterEach(async () => {
  await query('DELETE FROM establishments WHERE id = $1', [card.id]);
});

afterAll(async () => {
  await clearAllData();
});

/** Ссылка на фото партнёра, какой её отдаёт маршрут загрузки. */
const photo = (type, name) =>
  `${CLOUD}/c_limit,w_1920/f_auto,fl_progressive,q_auto/v1/establishments/temp/${partner.user.id}/${type}/${name}?_a=BAMAMiRg0`;

/** Тот же файл облака другой ссылкой: без размеров, другая версия и хвост. */
const respelled = (type, name) =>
  `${CLOUD}/v2/establishments/temp/${partner.user.id}/${type}/${name}?_a=other`;

const menuPdf = (name) =>
  `${CLOUD}/v1759600000/establishments/temp/${partner.user.id}/menu_pdf/${name}.pdf`;

const photos = (type, count, prefix = 'p') =>
  Array.from({ length: count }, (_, i) => photo(type, `${prefix}${i}`));

const thumbnail = (url) => url.replace('c_limit,w_1920', 'c_fill,h_300,w_400');

/** Карточка, какой она лежит на сервере: файлы одной корзины в этом порядке. */
const lay = async (type, links, { cover = null } = {}) => {
  for (const [position, url] of links.entries()) {
    await query(
      `INSERT INTO establishment_media
         (establishment_id, type, file_type, url, thumbnail_url, preview_url, position, is_primary)
       VALUES ($1, $2, $3, $4, $5, $4, $6, $7)`,
      [card.id, type, url.endsWith('.pdf') ? 'pdf' : 'image', url, thumbnail(url), position, url === cover],
    );
  }
  if (cover) await query('UPDATE establishments SET primary_image_url = $2 WHERE id = $1', [card.id, cover]);
};

/** Строки корзины в базе — по ссылке, порядок `sort()` в JS. */
const rowsOf = async (type) => (await query(
  'SELECT id, url FROM establishment_media WHERE establishment_id = $1 AND type = $2 ORDER BY url COLLATE "C"',
  [card.id, type],
)).rows;

const linksOf = async (type) => (await rowsOf(type)).map((row) => row.url);

const nameInDb = async () => (await query('SELECT name FROM establishments WHERE id = $1', [card.id])).rows[0].name;

const as = (method) => request(app)[method](`/api/v1/partner/establishments/${card.id}`)
  .set('Authorization', `Bearer ${partner.accessToken}`);

const save = (updates) => as('put').send(updates);

/** Карточка, какой её видит открытая форма. */
const openForm = async () => (await as('get').expect(200)).body.data.establishment;

describe.each(BUCKETS)('$list: форма назвала виденные файлы', ({ type, list, seen }) => {
  test('файл, которого форма не видела, остаётся', async () => {
    const [known, unseen] = [photo(type, 'known'), photo(type, 'unseen')];
    await lay(type, [known, unseen]);
    const before = await rowsOf(type);

    await save({ [list]: [known], [seen]: [known] }).expect(200);

    expect(await rowsOf(type)).toEqual(before);
  });

  test('файл, который форма видела и партнёр убрал, удаляется', async () => {
    const [kept, removed] = [photo(type, 'kept'), photo(type, 'removed')];
    await lay(type, [kept, removed]);

    await save({ [list]: [kept], [seen]: [kept, removed] }).expect(200);

    expect(await linksOf(type)).toEqual([kept]);
  });

  test('файл, убранный в другом окне, не возвращается', async () => {
    const [kept, gone] = [photo(type, 'kept'), photo(type, 'gone')];
    await lay(type, [kept]);

    await save({ [list]: [kept, gone], [seen]: [kept, gone] }).expect(200);

    expect(await linksOf(type)).toEqual([kept]);
  });

  test('новый файл формы добавляется', async () => {
    const [known, added] = [photo(type, 'known'), photo(type, 'added')];
    await lay(type, [known]);

    await save({ [list]: [known, added], [seen]: [known] }).expect(200);

    expect(await linksOf(type)).toEqual([added, known]);
  });

  test('виденных нет ([]) — не удаляется ничего, а новый файл добавляется', async () => {
    const [first, second, added] = [photo(type, 'a'), photo(type, 'b'), photo(type, 'c')];
    await lay(type, [first, second]);
    const before = await rowsOf(type);

    await save({ [list]: [], [seen]: [] }).expect(200);
    expect(await rowsOf(type)).toEqual(before);

    await save({ [list]: [added], [seen]: [] }).expect(200);
    expect(await linksOf(type)).toEqual([first, second, added]);
  });

  test('виденные без самого списка не меняют файлов', async () => {
    const [first, second] = [photo(type, 'a'), photo(type, 'b')];
    await lay(type, [first, second]);
    const before = await rowsOf(type);

    await save({ description: 'Новое описание', [seen]: [first] }).expect(200);

    expect(await rowsOf(type)).toEqual(before);
  });

  test('поля нет — как прежде: чего нет в списке, удаляется, чего нет в карточке — добавляется', async () => {
    const [kept, unnamed, added] = [photo(type, 'kept'), photo(type, 'unnamed'), photo(type, 'added')];
    await lay(type, [kept, unnamed]);

    await save({ [list]: [kept, added] }).expect(200);
    expect(await linksOf(type)).toEqual([added, kept]);

    await save({ [list]: [] }).expect(200);
    expect(await linksOf(type)).toEqual([]);
  });
});

describe('две корзины и сравнение файлов', () => {
  test('виденные названы для одной корзины — другая сохраняется как прежде', async () => {
    const [menu1, menu2] = [photo('menu', 'a'), photo('menu', 'b')];
    const [hall1, hall2] = [photo('interior', 'a'), photo('interior', 'b')];
    await lay('menu', [menu1, menu2]);
    await lay('interior', [hall1, hall2]);

    await save({ menu_photos: [menu1], menu_photos_seen: [menu1], interior_photos: [hall1] }).expect(200);
    expect(await linksOf('menu')).toEqual([menu1, menu2]);
    expect(await linksOf('interior')).toEqual([hall1]);

    await save({ interior_photos: [], interior_photos_seen: [], menu_photos: [menu1] }).expect(200);
    expect(await linksOf('menu')).toEqual([menu1]);
    expect(await linksOf('interior')).toEqual([hall1]);
  });

  test('меню — по файлу облака: виденный под другой ссылкой удаляется и не возвращается', async () => {
    await lay('menu', [photo('menu', 'a')]);

    await save({ menu_photos: [], menu_photos_seen: [respelled('menu', 'a')] }).expect(200);
    expect(await linksOf('menu')).toEqual([]);

    await save({ menu_photos: [respelled('menu', 'a')], menu_photos_seen: [photo('menu', 'a')] }).expect(200);
    expect(await linksOf('menu')).toEqual([]);
  });

  test('фото заведения — буква в букву: виденное под другой ссылкой не виденное', async () => {
    const hall = photo('interior', 'a');
    await lay('interior', [hall]);

    await save({ interior_photos: [], interior_photos_seen: [respelled('interior', 'a')] }).expect(200);

    expect(await linksOf('interior')).toEqual([hall]);
  });

  test('фото фасада прежнего вида: виденное и убранное удаляется, без поля — остаётся, как прежде', async () => {
    const [hall, facade] = [photo('interior', 'hall'), photo('interior', 'facade')];
    await lay('interior', [hall]);
    await lay('exterior', [facade]);

    await save({ interior_photos: [hall] }).expect(200);
    expect(await linksOf('exterior')).toEqual([facade]);

    await save({ interior_photos: [hall], interior_photos_seen: [hall, facade] }).expect(200);
    expect(await linksOf('exterior')).toEqual([]);
  });
});

describe('файл меню — вместе с заданием распознавания и блюдами', () => {
  /** Задания и блюда карточки — по файлам. */
  const recognition = async () => ({
    jobs: (await query(
      `SELECT m.url, j.status FROM ocr_jobs j JOIN establishment_media m ON m.id = j.media_id
       WHERE j.establishment_id = $1 ORDER BY m.url COLLATE "C"`,
      [card.id],
    )).rows,
    dishes: (await query(
      `SELECT m.url, i.id, i.item_name, i.price_byn FROM menu_items i JOIN establishment_media m ON m.id = i.media_id
       WHERE i.establishment_id = $1 ORDER BY m.url COLLATE "C"`,
      [card.id],
    )).rows,
  });

  /** Файл распознан, и у него есть блюдо с ценой, которую партнёр поправил. */
  const recognise = async (url) => {
    const { rows: [{ id }] } = await query(
      'SELECT id FROM establishment_media WHERE establishment_id = $1 AND url = $2',
      [card.id, url],
    );
    await query("UPDATE ocr_jobs SET status = 'done', completed_at = NOW() WHERE media_id = $1", [id]);
    await query(
      "INSERT INTO menu_items (establishment_id, media_id, item_name, price_byn) VALUES ($1, $2, 'Борщ', 12.50)",
      [card.id, id],
    );
  };

  test('меню добавили с компьютера, когда на телефоне уже была открыта форма: её сохранение оставляет файл, задание и блюда', async () => {
    const [first, added] = [photo('menu', 'first'), photo('menu', 'added')];
    await save({ menu_photos: [first] }).expect(200);
    const phone = await openForm();
    await save({ menu_photos: [first, added], menu_photos_seen: [first] }).expect(200);
    await recognise(added);
    const before = await recognition();
    expect(before.jobs).toEqual([{ url: added, status: 'done' }, { url: first, status: 'pending' }]);
    expect(before.dishes).toEqual([expect.objectContaining({ url: added, item_name: 'Борщ', price_byn: '12.50' })]);

    await save({
      description: 'Описание с телефона',
      menu_photos: phone.menu_photos,
      menu_photos_seen: phone.menu_photos,
    }).expect(200);

    expect(await recognition()).toEqual(before);
  });

  test('виденный и убранный файл уходит вместе с заданием и блюдами', async () => {
    const [kept, removed] = [photo('menu', 'kept'), photo('menu', 'removed')];
    await save({ menu_photos: [kept, removed] }).expect(200);
    await recognise(removed);

    await save({ menu_photos: [kept], menu_photos_seen: [kept, removed] }).expect(200);

    expect(await recognition()).toEqual({ jobs: [{ url: kept, status: 'pending' }], dishes: [] });
  });

  test('убранный в другом окне файл не распознаётся заново', async () => {
    const [kept, gone] = [photo('menu', 'kept'), photo('menu', 'gone')];
    await save({ menu_photos: [kept, gone] }).expect(200);
    const phone = await openForm();
    await save({ menu_photos: [kept], menu_photos_seen: [kept, gone] }).expect(200);

    await save({ menu_photos: phone.menu_photos, menu_photos_seen: phone.menu_photos }).expect(200);

    expect(phone.menu_photos).toEqual([kept, gone]);
    expect(await recognition()).toEqual({ jobs: [{ url: kept, status: 'pending' }], dishes: [] });
  });

  test('новый файл формы встаёт в очередь распознавания', async () => {
    const [known, added] = [photo('menu', 'known'), photo('menu', 'added')];
    await lay('menu', [known]);

    await save({ menu_photos: [known, added], menu_photos_seen: [known] }).expect(200);

    expect((await recognition()).jobs).toEqual([{ url: added, status: 'pending' }]);
  });
});

describe('из-за файла, убранного в другом окне, отказа нет', () => {
  test('файл загружен с другой учётки (карточку передали партнёру)', async () => {
    const own = photo('interior', 'own');
    const foreign = `${CLOUD}/v1/establishments/temp/${randomUUID()}/interior/seed`;
    await lay('interior', [own]);

    await save({ name: 'Новое имя', interior_photos: [own, foreign], interior_photos_seen: [own, foreign] }).expect(200);

    expect(await linksOf('interior')).toEqual([own]);
    expect(await nameInDb()).toBe('Новое имя');
  });

  test('с ним стало бы три PDF', async () => {
    await lay('menu', [menuPdf('b'), menuPdf('c')]);

    await save({
      menu_photos: [menuPdf('a'), menuPdf('b')],
      menu_photos_seen: [menuPdf('a'), menuPdf('b')],
    }).expect(200);

    expect(await linksOf('menu')).toEqual([menuPdf('b'), menuPdf('c')]);
  });

  test.each([
    { type: 'menu', list: 'menu_photos', seen: 'menu_photos_seen', limit: 20 },
    { type: 'interior', list: 'interior_photos', seen: 'interior_photos_seen', limit: 30 },
  ])('$list: с ним фото стало бы больше $limit', async ({ type, list, seen, limit }) => {
    const stored = photos(type, limit);
    const named = [...stored, photo(type, 'gone')];
    await lay(type, stored);

    await save({ [list]: named, [seen]: named }).expect(200);

    expect(await linksOf(type)).toEqual([...stored].sort());
  });
});

describe('негодный список — 422, в базу не записано ничего', () => {
  const state = async () => [await nameInDb(), await rowsOf('menu'), await rowsOf('interior')];

  beforeEach(async () => {
    await lay('menu', [photo('menu', 'a'), menuPdf('b')]);
    await lay('interior', [photo('interior', 'a')]);
  });

  test.each(['menu_photos', 'menu_photos_seen', 'interior_photos', 'interior_photos_seen'])('%s', async (field) => {
    const before = await state();
    const bad = {
      'null': null,
      'false': false,
      'пустая строка': '',
      'строка': photo('menu', 'a'),
      'число': 5,
      'объект': { 0: photo('menu', 'a') },
      'null в списке': [null],
      'число в списке': [5],
      'объект в списке': [{ url: photo('menu', 'a') }],
      'список в списке': [[photo('menu', 'a')]],
      'ссылок больше двухсот': photos('menu', 201),
    };

    for (const [what, value] of Object.entries(bad)) {
      // Само по себе такое сохранение убирает все файлы и меняет название.
      const response = await save({ name: 'Новое имя', menu_photos: [], interior_photos: [], [field]: value });

      const { code, details } = response.body.error ?? {};
      expect([what, response.status, code, details?.map((d) => d.field)])
        .toEqual([what, 422, 'VALIDATION_ERROR', [field]]);
      expect([what, await state()]).toEqual([what, before]);
    }
  });
});

describe('обложка', () => {
  const coverInDb = async () => ({
    catalog: (await query('SELECT primary_image_url FROM establishments WHERE id = $1', [card.id])).rows[0].primary_image_url,
    marked: (await query(
      'SELECT url FROM establishment_media WHERE establishment_id = $1 AND is_primary',
      [card.id],
    )).rows.map((row) => row.url),
  });

  let first;
  let cover;
  let gone;

  beforeEach(async () => {
    // Обложка — не первое фото: первым сервер заменил бы её, сняв отметку.
    [first, cover, gone] = [photo('interior', 'first'), photo('interior', 'cover'), photo('interior', 'gone')];
    await lay('interior', [first, cover], { cover });
  });

  test('названо фото, убранное в другом окне, — обложка прежняя', async () => {
    const form = [gone, first, cover];

    await save({ interior_photos: form, interior_photos_seen: form, primary_photo: gone }).expect(200);

    expect(await coverInDb()).toEqual({ catalog: cover, marked: [cover] });
  });

  test('названо фото, которого в карточке нет, и виденных форма не назвала — обложка прежняя', async () => {
    await save({ interior_photos: [first, cover], primary_photo: gone }).expect(200);

    expect(await coverInDb()).toEqual({ catalog: cover, marked: [cover] });
  });

  test('названо фото карточки — оно и становится обложкой', async () => {
    const form = [first, cover];

    await save({ interior_photos: form, interior_photos_seen: form, primary_photo: first }).expect(200);

    expect(await coverInDb()).toEqual({ catalog: first, marked: [first] });
  });

  test('обложку убрали этим же сохранением, а названного фото в карточке нет — обложкой становится первое', async () => {
    await save({ interior_photos: [first], interior_photos_seen: [first, cover], primary_photo: gone }).expect(200);

    expect(await coverInDb()).toEqual({ catalog: first, marked: [first] });
  });
});

describe('ответ на сохранение несёт фото и файлы меню — такими, как при чтении карточки', () => {
  const media = ({ interior_photos, menu_photos, primary_photo }) => ({ interior_photos, menu_photos, primary_photo });

  test('сохранили одни часы', async () => {
    const [hall, cover] = [photo('interior', 'a'), photo('interior', 'b')];
    const [menu, pdf] = [photo('menu', 'a'), menuPdf('b')];
    await lay('interior', [hall, cover], { cover });
    await lay('menu', [menu, pdf]);

    const { body } = await save({ working_hours: { monday: { open: '09:00', close: '21:00' } } }).expect(200);

    expect(media(body.data.establishment)).toEqual({
      interior_photos: [hall, cover],
      menu_photos: [menu, pdf],
      primary_photo: { url: cover, thumbnail_url: thumbnail(cover) },
    });
    expect(media(body.data.establishment)).toEqual(media(await openForm()));
  });

  test('сохранили списки: в ответе — карточка после сохранения, с файлом, которого форма не видела, и новой обложкой', async () => {
    const [hall, removed] = [photo('interior', 'a'), photo('interior', 'b')];
    const [menu, unseen, added] = [photo('menu', 'a'), photo('menu', 'b'), photo('menu', 'c')];
    await lay('interior', [removed, hall], { cover: removed });
    await lay('menu', [menu, unseen]);

    const { body } = await save({
      interior_photos: [hall],
      interior_photos_seen: [removed, hall],
      menu_photos: [menu, added],
      menu_photos_seen: [menu],
    }).expect(200);

    expect(media(body.data.establishment)).toEqual({
      interior_photos: [hall],
      menu_photos: [menu, unseen, added],
      primary_photo: { url: hall, thumbnail_url: thumbnail(hall) },
    });
    expect(media(body.data.establishment)).toEqual(media(await openForm()));
  });

  test('фото и меню у карточки нет — пустые списки, обложки нет', async () => {
    const { body } = await save({ description: 'Новое описание' }).expect(200);

    expect(media(body.data.establishment)).toEqual({ interior_photos: [], menu_photos: [], primary_photo: null });
  });
});

describe('предел фото — по тому, что останется в карточке', () => {
  /** Отказ до первой записи: то же сохранение меняет название и убирает фото зала. */
  const expectRefusal = async (text, updates) => {
    const state = async () => [await nameInDb(), await rowsOf('menu'), await rowsOf('interior')];
    const before = await state();

    const response = await save({ name: 'Новое имя', ...updates });

    expect([response.status, response.body.error?.code, response.body.message])
      .toEqual([403, 'MEDIA_LIMIT_EXCEEDED', text]);
    expect(await state()).toEqual(before);
  };

  test('меню: 20 фото сохраняются, 21-е — отказ', async () => {
    const hall = photo('interior', 'a');
    await lay('interior', [hall]);

    await expectRefusal(MENU_LIMIT, {
      menu_photos: photos('menu', 21), menu_photos_seen: [], interior_photos: [], interior_photos_seen: [hall],
    });
    await expectRefusal(MENU_LIMIT, { menu_photos: photos('menu', 21), interior_photos: [] });

    await save({ menu_photos: photos('menu', 20), menu_photos_seen: [] }).expect(200);
    expect(await linksOf('menu')).toHaveLength(20);
  });

  test('меню: 20 фото и 2 PDF сохраняются — PDF в предел фото не входят', async () => {
    const files = [...photos('menu', 20), menuPdf('a'), menuPdf('b')];

    await save({ menu_photos: files, menu_photos_seen: [] }).expect(200);
    expect(await linksOf('menu')).toHaveLength(22);

    await save({ menu_photos: files }).expect(200);
    expect(await linksOf('menu')).toHaveLength(22);
  });

  test('меню: карточка с 25 фото сохраняется и меняет фото на фото, 26-е — отказ', async () => {
    const stored = photos('menu', 25);
    await lay('menu', stored);

    await save({ menu_photos: stored }).expect(200);
    await save({ menu_photos: stored, menu_photos_seen: stored }).expect(200);
    await expectRefusal(MENU_LIMIT, { menu_photos: [...stored, photo('menu', 'new')] });
    await expectRefusal(MENU_LIMIT, { menu_photos: [...stored, photo('menu', 'new')], menu_photos_seen: stored });
    expect(await linksOf('menu')).toEqual([...stored].sort());

    const replaced = [...stored.slice(1), photo('menu', 'new')];
    await save({ menu_photos: replaced, menu_photos_seen: stored }).expect(200);
    expect(await linksOf('menu')).toEqual([...replaced].sort());
  });

  test('меню: 25 фото и 2 PDF, убрали PDF — предел считает одни фото', async () => {
    const stored = [...photos('menu', 25), menuPdf('a'), menuPdf('b')];
    await lay('menu', stored);

    await save({ menu_photos: stored.slice(0, 26), menu_photos_seen: stored }).expect(200);
    expect(await linksOf('menu')).toHaveLength(26);

    await expectRefusal(MENU_LIMIT, {
      menu_photos: [...stored.slice(0, 25), photo('menu', 'new')], menu_photos_seen: stored,
    });
  });

  test.each([
    { type: 'menu', list: 'menu_photos', seen: 'menu_photos_seen', limit: 20, text: MENU_LIMIT },
    { type: 'interior', list: 'interior_photos', seen: 'interior_photos_seen', limit: 30, text: VENUE_LIMIT },
  ])('$list: файлы, которых форма не видела, в предел $limit входят', async ({ type, list, seen, limit, text }) => {
    await lay(type, photos(type, limit - 2, 'unseen'));

    await expectRefusal(text, { [list]: photos(type, 3, 'new'), [seen]: [] });

    await save({ [list]: photos(type, 2, 'new'), [seen]: [] }).expect(200);
    expect(await linksOf(type)).toHaveLength(limit);
  });
});
