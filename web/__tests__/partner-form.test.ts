/**
 * Partner wizard form ↔ payload builders (Phase C Slice 1, Segment B).
 *   toCreatePayload — the toJson analog (city-center assist, address join, canon).
 *   toUpdatePayload — includes menu PDF urls in menu_photos (data-loss guard).
 *   fromDetail      — edit / copy-from-previous hydration.
 */
import type { PartnerEstablishmentDetail } from '@/lib/api/types';
import {
  emptyForm,
  fromDetail,
  toCreatePayload,
  toUpdatePayload,
  type WizardFormState,
} from '@/lib/partner/form';

describe('toCreatePayload', () => {
  it('substitutes the city-center coordinates when lat/lng are unset (Decision 5)', () => {
    const f: WizardFormState = {
      ...emptyForm(),
      name: 'Кафе',
      city: 'Гомель',
      street: 'ул. Советская',
      building: '5',
      categories: ['Кафе'],
      cuisines: ['Народная'],
    };
    const p = toCreatePayload(f);
    expect(p.latitude).toBeCloseTo(52.42);
    expect(p.longitude).toBeCloseTo(31.0);
    expect(p.address).toBe('ул. Советская, 5');
  });

  it('keeps explicit coordinates and omits empty optionals', () => {
    const f: WizardFormState = {
      ...emptyForm(),
      name: 'Бар',
      city: 'Минск',
      street: 'пр. Независимости',
      categories: ['Бар'],
      cuisines: ['Авторская'],
      latitude: 53.9,
      longitude: 27.56,
      attributes: ['wifi', 'parking'],
      workingHours: {
        ...emptyForm().workingHours,
        friday: { isOpen: true, open: '12:00', close: '00:00' },
      },
    };
    const p = toCreatePayload(f);
    expect(p.latitude).toBe(53.9);
    expect(p.longitude).toBe(27.56);
    expect(p.attributes).toEqual({ wifi: true, parking: true });
    expect(p.working_hours.friday).toEqual({
      is_open: true,
      open: '12:00',
      close: '00:00',
    });
    expect(p.working_hours.monday).toEqual({ is_open: false });
    expect('description' in p).toBe(false);
    expect('phone' in p).toBe(false);
  });

  it('carries media separated into interior/menu/pdf', () => {
    const f: WizardFormState = {
      ...emptyForm(),
      name: 'Кафе',
      city: 'Минск',
      street: 'ул. 1',
      categories: ['Кафе'],
      cuisines: ['Народная'],
      interiorPhotos: [{ url: 'i1.jpg' }],
      menuPhotos: [{ url: 'm1.jpg' }],
      menuPdfs: [
        { url: 'menu.pdf', thumbnail_url: 't', preview_url: 'p', file_name: 'menu.pdf' },
      ],
      primaryPhotoUrl: 'i1.jpg',
    };
    const p = toCreatePayload(f);
    expect(p.interior_photos).toEqual(['i1.jpg']);
    expect(p.menu_photos).toEqual(['m1.jpg']);
    expect(p.menu_pdfs).toHaveLength(1);
    expect(p.primary_photo).toBe('i1.jpg');
  });
});

describe('toUpdatePayload', () => {
  it('includes menu PDF urls in menu_photos so the PUT sync does not delete them', () => {
    const f: WizardFormState = {
      ...emptyForm(),
      name: 'Кафе',
      city: 'Минск',
      street: 'ул. 1',
      categories: ['Кафе'],
      cuisines: ['Народная'],
      menuPhotos: [{ url: 'm1.jpg' }],
      menuPdfs: [
        { url: 'menu.pdf', thumbnail_url: 't', preview_url: 'p', file_name: 'menu.pdf' },
      ],
    };
    const u = toUpdatePayload(f);
    expect(u.menu_photos).toEqual(['m1.jpg', 'menu.pdf']);
    // PUT does not process menu_pdfs (asymmetry Q1).
    expect('menu_pdfs' in u).toBe(false);
    // Image arrays are always present (even empty) for delete-missing sync.
    expect(Array.isArray(u.interior_photos)).toBe(true);
  });
});

/*
 * Сохранение удаляет только то, что партнёр убрал сам (V5, 11.12.2026). Рядом с
 * каждым списком файлов уходит список виденных — тех, про которые форма знает,
 * что они лежат на сервере (`saved`). Сервер удаляет файл, только если он виден
 * и в списке его нет. Как это живёт в мастере — cabinet-wizard-media.test.tsx.
 */
describe('toUpdatePayload — виденные файлы', () => {
  const pdf = (url: string) => ({ url, thumbnail_url: url, preview_url: url, file_name: url });
  const onServer = (): WizardFormState => ({
    ...emptyForm(),
    interiorPhotos: [{ url: 'i1.jpg' }, { url: 'i2.jpg' }],
    menuPhotos: [{ url: 'm1.jpg' }, { url: 'm2.jpg' }],
    menuPdfs: [pdf('menu.pdf')],
    primaryPhotoUrl: 'i1.jpg',
  });

  it('виденные — файлы сервера, а не те, что сейчас в форме', () => {
    const u = toUpdatePayload(
      {
        ...onServer(),
        interiorPhotos: [{ url: 'i2.jpg' }, { url: 'i3.jpg' }],
        menuPhotos: [{ url: 'm3.jpg' }, { url: 'm1.jpg' }],
        menuPdfs: [pdf('menu2.pdf')],
      },
      onServer(),
    );
    expect(u.interior_photos).toEqual(['i2.jpg', 'i3.jpg']);
    expect(u.interior_photos_seen).toEqual(['i1.jpg', 'i2.jpg']);
    expect(u.menu_photos).toEqual(['m3.jpg', 'm1.jpg', 'menu2.pdf']);
    expect(u.menu_photos_seen).toEqual(['m1.jpg', 'm2.jpg', 'menu.pdf']);
  });

  it('убрали всё — списки пусты, виденные на месте: сервер удалит ровно их', () => {
    const u = toUpdatePayload(
      { ...onServer(), interiorPhotos: [], menuPhotos: [], menuPdfs: [], primaryPhotoUrl: null },
      onServer(),
    );
    expect(u.interior_photos).toEqual([]);
    expect(u.interior_photos_seen).toEqual(['i1.jpg', 'i2.jpg']);
    expect(u.menu_photos).toEqual([]);
    expect(u.menu_photos_seen).toEqual(['m1.jpg', 'm2.jpg', 'menu.pdf']);
  });

  it.each([
    ['нет `saved`', undefined],
    ['`saved` — null', null],
  ])('форма ничего не знает о сервере (%s) — пустые списки, а не пропуск поля', (_name, saved) => {
    const u = toUpdatePayload(onServer(), saved);
    expect(u.interior_photos_seen).toEqual([]);
    expect(u.menu_photos_seen).toEqual([]);
  });

  it('PDF, приложенный формой к карточке сразу, виден — и в списке, и когда его из списка убрали', () => {
    const attached = { ...onServer(), menuPdfs: [pdf('menu.pdf'), pdf('new.pdf')], attachedPdfUrls: ['new.pdf'] };
    const all = ['m1.jpg', 'm2.jpg', 'menu.pdf', 'new.pdf'];
    expect(toUpdatePayload(attached, onServer()).menu_photos_seen).toEqual(all);
    const removed = { ...attached, menuPdfs: [pdf('menu.pdf')] };
    expect(toUpdatePayload(removed, onServer()).menu_photos_seen).toEqual(all);

    // Сохранилось с ним — виден как все, второй раз не назван.
    expect(toUpdatePayload(removed, attached).menu_photos_seen).toEqual(all);
    // Сохранилось без него — сервер его удалил, знать о нём больше нечего.
    expect(toUpdatePayload(removed, removed).menu_photos_seen).toEqual(['m1.jpg', 'm2.jpg', 'menu.pdf']);
  });

  it('создание карточки виденных не называет: на сервере её ещё нет', () => {
    const created = toCreatePayload(onServer());
    expect('interior_photos_seen' in created).toBe(false);
    expect('menu_photos_seen' in created).toBe(false);
  });

  it('обложка уходит, только если она не та, что на сервере', () => {
    expect('primary_photo' in toUpdatePayload(onServer(), onServer())).toBe(false);
    expect(toUpdatePayload({ ...onServer(), primaryPhotoUrl: 'i2.jpg' }, onServer()).primary_photo).toBe('i2.jpg');
    // Убрали все фото — обложки нет, называть нечего.
    expect('primary_photo' in toUpdatePayload({ ...onServer(), primaryPhotoUrl: null }, onServer())).toBe(false);
  });
});

/*
 * Стёртое при правке доходит до сервера (сверка находок тестировщика с сайтом,
 * 18.10, пункт С7). Для сервера отсутствующее поле — «не менять», поэтому
 * стёртое шлётся явно: '' для описания, {} для удобств, null для телефона,
 * почты, сайта и среднего чека — и только если на сервере значение было.
 */
describe('toUpdatePayload — часы с незаполненным днём', () => {
  const hours = (tuesday: { isOpen: boolean; open: string; close: string }) => ({
    ...emptyForm().workingHours,
    monday: { isOpen: true, open: '10:00', close: '22:00' },
    tuesday,
  });

  it('пока у открытого дня нет времени, часы не отправляются, остальное — как обычно', () => {
    const u = toUpdatePayload({
      ...emptyForm(),
      name: 'Бар',
      description: 'Новое описание',
      workingHours: hours({ isOpen: true, open: '12:00', close: '' }),
    });

    expect('working_hours' in u).toBe(false);
    expect(u.description).toBe('Новое описание');
  });

  it('день заполнен — часы уходят целиком', () => {
    const u = toUpdatePayload({
      ...emptyForm(),
      name: 'Бар',
      workingHours: hours({ isOpen: true, open: '12:00', close: '02:00' }),
    });

    expect(u.working_hours?.monday).toEqual({ is_open: true, open: '10:00', close: '22:00' });
    expect(u.working_hours?.tuesday).toEqual({ is_open: true, open: '12:00', close: '02:00' });
    expect(u.working_hours?.sunday).toEqual({ is_open: false });
  });

  it('день снова выходной — часы уходят: пустое время выходному не мешает', () => {
    const u = toUpdatePayload({
      ...emptyForm(),
      name: 'Бар',
      workingHours: hours({ isOpen: false, open: '', close: '' }),
    });

    expect(u.working_hours?.tuesday).toEqual({ is_open: false });
  });
});

describe('toUpdatePayload — стёртые поля', () => {
  const filled = (): WizardFormState => ({
    ...emptyForm(),
    name: 'Кафе',
    city: 'Минск',
    street: 'ул. 1',
    categories: ['Кафе'],
    cuisines: ['Народная'],
    description: 'Уютное кафе',
    phone: '+375291234567',
    email: 'info@kafe.by',
    website: 'kafe.by',
    priceRange: '$$',
    attributes: ['wifi'],
  });
  const erased = (): WizardFormState => ({
    ...filled(),
    description: '  ',
    phone: '',
    email: '',
    website: '',
    priceRange: '',
    attributes: [],
  });

  it('шлёт «стереть» для каждого поля, которое было заполнено на сервере', () => {
    const u = toUpdatePayload(erased(), filled());
    expect(u.description).toBe('');
    expect(u.phone).toBeNull();
    expect(u.email).toBeNull();
    expect(u.website).toBeNull();
    expect(u.price_range).toBeNull();
    expect(u.attributes).toEqual({});
  });

  it('не шлёт пустое поле, которого на сервере и не было', () => {
    const u = toUpdatePayload(erased(), erased());
    for (const key of ['description', 'phone', 'email', 'website', 'price_range', 'attributes']) {
      expect(key in u).toBe(false);
    }
  });

  it('без сведений о сервере (нет `saved`) — как раньше, пустое не шлётся', () => {
    const u = toUpdatePayload(erased());
    expect('phone' in u).toBe(false);
    expect('description' in u).toBe(false);
  });

  it('заполненное шлётся значением, не «стереть»', () => {
    const u = toUpdatePayload(filled(), erased());
    expect(u.phone).toBe('+375291234567');
    expect(u.price_range).toBe('$$');
    expect(u.attributes).toEqual({ wifi: true });
  });
});

function detail(
  over: Partial<PartnerEstablishmentDetail>,
): PartnerEstablishmentDetail {
  return {
    name: 'Кафе «Эталон»',
    description: 'Описание',
    city: 'Минск',
    address: 'ул. Ленина, 5',
    latitude: 53.9,
    longitude: 27.56,
    phone: '+375291234567',
    email: 'a@b.by',
    website: 'b.by',
    categories: ['Кафе'],
    cuisines: ['Народная'],
    price_range: '$$',
    attributes: { wifi: true, banquets: true, kids: true, parking: false },
    interior_photos: ['i1.jpg'],
    menu_photos: ['m1.jpg', 'menu.pdf'],
    primary_photo: { url: 'i1.jpg', thumbnail_url: null },
    working_hours: {
      monday: { is_open: true, open: '09:00', close: '18:00' },
      tuesday: { is_open: false },
    },
    ...over,
  } as unknown as PartnerEstablishmentDetail;
}

describe('fromDetail (edit / copy hydration)', () => {
  it('maps scalars, splits media by the .pdf heuristic, and folds address into street', () => {
    const f = fromDetail(detail({}));
    expect(f.name).toBe('Кафе «Эталон»');
    expect(f.priceRange).toBe('$$');
    expect(f.city).toBe('Минск');
    expect(f.street).toBe('ул. Ленина, 5');
    expect(f.building).toBe('');
    expect(f.interiorPhotos).toEqual([{ url: 'i1.jpg' }]);
    expect(f.menuPhotos).toEqual([{ url: 'm1.jpg' }]);
    expect(f.menuPdfs).toHaveLength(1);
    expect(f.menuPdfs[0]).toMatchObject({ url: 'menu.pdf', file_name: 'menu.pdf' });
    expect(f.primaryPhotoUrl).toBe('i1.jpg');
  });

  it('filters attributes to the canon (drops legacy non-canon writer keys and false values)', () => {
    const f = fromDetail(detail({}));
    // wifi is canon+true → kept; banquets/kids are non-canon → dropped; parking canon but false → dropped.
    expect(f.attributes).toEqual(['wifi']);
  });

  it('normalizes canonical per-day working hours', () => {
    const f = fromDetail(detail({}));
    expect(f.workingHours.monday).toEqual({
      isOpen: true,
      open: '09:00',
      close: '18:00',
    });
    expect(f.workingHours.tuesday.isOpen).toBe(false);
  });

  it.each<[string, unknown]>([
    ['пустое время (так сохранял кабинет)', { is_open: true, open: '', close: '' }],
    ['время, которого нет', { is_open: true, open: '25:99', close: 'abc' }],
    ['время числом', { open: 10, close: 22 }],
    ['строка с мусором', '25:99-abc'],
    ['число', 42],
  ])('%s — открытый день с пустым временем, а не выходной', (_, entry) => {
    const f = fromDetail(detail({ working_hours: { monday: entry } }));
    expect(f.workingHours.monday).toEqual({ isOpen: true, open: '', close: '' });
  });

  it('одно правильное время сохраняется', () => {
    const f = fromDetail(
      detail({ working_hours: { monday: { open: '10:00', close: '' } } }),
    );
    expect(f.workingHours.monday).toEqual({ isOpen: true, open: '10:00', close: '' });
  });

  it('дня нет в записи — день не заполнен, а не выходной: автосохранение не должно его закрыть', () => {
    const blank = { isOpen: true, open: '', close: '' };
    expect(fromDetail(detail({ working_hours: {} })).workingHours.monday).toEqual(blank);
    expect(fromDetail(detail({ working_hours: null })).workingHours.monday).toEqual(blank);

    const f = fromDetail(detail({ working_hours: { monday: '10:00-22:00' } }));
    expect(f.workingHours.tuesday).toEqual(blank);
    expect('working_hours' in toUpdatePayload(f)).toBe(false);
  });

  it('parses legacy string working hours', () => {
    const f = fromDetail(detail({ working_hours: { monday: '10:00-22:00' } }));
    expect(f.workingHours.monday).toEqual({
      isOpen: true,
      open: '10:00',
      close: '22:00',
    });
  });
});
