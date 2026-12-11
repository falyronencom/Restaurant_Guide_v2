/**
 * Мастер кабинета партнёра — фото и файлы меню (V5, 11.12.2026): сохранение
 * карточки удаляет только то, что партнёр сам убрал в этой форме.
 *
 * Вместе со списками файлов форма называет виденные (interior_photos_seen,
 * menu_photos_seen) — те, про которые знает, что они лежат на сервере: с ними
 * она открылась или они ушли с её последним удачным сохранением. Сервер удаляет
 * файл, только если он назван виденным и в списке его больше нет; файл, который
 * добавили в другом окне, форма виденным не назовёт — и он останется.
 * Здесь же — предел 20 фото меню и загрузка, во время которой партнёр правит.
 * Сеть подменена на уровне клиентских вызовов (lib/partner/client, upload).
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { EstablishmentWizard } from '@/components/cabinet/wizard/EstablishmentWizard';
import type { PartnerEstablishmentDetail } from '@/lib/api/types';
import {
  createEstablishmentAction,
  loadEstablishmentForEdit,
  submitEstablishmentAction,
  updateEstablishmentAction,
} from '@/lib/partner/client';
import { fromDetail } from '@/lib/partner/form';
import { uploadMedia, uploadMediaToEstablishment } from '@/lib/partner/upload';

jest.mock('@/components/auth/AuthProvider', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'u1', email: 'p@e.by', name: 'П', role: 'partner', avatarUrl: null },
    applySession: jest.fn(),
  }),
}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/lib/partner/client', () => ({
  createEstablishmentAction: jest.fn(),
  updateEstablishmentAction: jest.fn(),
  submitEstablishmentAction: jest.fn(),
  loadEstablishmentForEdit: jest.fn(),
  loadEstablishments: jest.fn(() => Promise.resolve({ ok: true, establishments: [] })),
  resumeEstablishmentAction: jest.fn(),
}));
jest.mock('@/lib/partner/page-refresh-client', () => ({ followPageRefresh: jest.fn() }));
jest.mock('@/lib/partner/upload', () => ({
  ...jest.requireActual('@/lib/partner/upload'),
  uploadMedia: jest.fn(),
  uploadMediaToEstablishment: jest.fn(),
}));

const createMock = createEstablishmentAction as jest.Mock;
const updateMock = updateEstablishmentAction as jest.Mock;
const loadMock = loadEstablishmentForEdit as jest.Mock;
const submitMock = submitEstablishmentAction as jest.Mock;
/** Загрузка фото (временный файл) и PDF, который при правке прикладывается к карточке сразу. */
const uploadMock = uploadMedia as jest.Mock;
const attachMock = uploadMediaToEstablishment as jest.Mock;

const at = (name: string) => `https://res.cloudinary.com/davrzdre8/image/upload/establishments/${name}`;
const HALL = at('hall.jpg');
const TERRACE = at('terrace.jpg');
const MENU_1 = at('menu-1.jpg');
const MENU_2 = at('menu-2.jpg');
const MENU_PDF = at('old.pdf');
const NEW_HALL = at('new-hall.jpg');
const NEW_MENU = at('new-menu.jpg');
const NEW_PDF = at('new.pdf');

/** Карточка, как её отдаёт сервер: два фото заведения, два фото меню и PDF. */
function onServer(over: Partial<PartnerEstablishmentDetail> = {}): PartnerEstablishmentDetail {
  const dayOff = { is_open: false };
  return {
    id: 'e1',
    name: 'Кафе у моста',
    description: 'Уютное кафе',
    city: 'Минск',
    address: 'ул. Немига, 5',
    latitude: 53.9,
    longitude: 27.55,
    phone: null,
    email: null,
    website: null,
    categories: ['Кафе'],
    cuisines: ['Народная'],
    price_range: null,
    attributes: {},
    interior_photos: [HALL, TERRACE],
    menu_photos: [MENU_1, MENU_2, MENU_PDF],
    primary_photo: { url: HALL, thumbnail_url: null },
    working_hours: {
      monday: { is_open: true, open: '09:00', close: '18:00' },
      tuesday: dayOff,
      wednesday: dayOff,
      thursday: dayOff,
      friday: dayOff,
      saturday: dayOff,
      sunday: dayOff,
    },
    status: 'active',
    moderation_notes: null,
    ...over,
  } as unknown as PartnerEstablishmentDetail;
}

/** A promise the test resolves by hand — a save or an upload still under way. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function tick(ms = 0) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
}

/** Начатая загрузка дошла, и прошло время, после которого форма сохраняется сама. */
async function autosave() {
  await tick();
  await tick(800);
}

/** Форма правки открыта; сохранение, которое она делает при открытии, прошло. */
async function openCard(over: Partial<PartnerEstablishmentDetail> = {}) {
  const card = onServer(over);
  render(
    <EstablishmentWizard
      mode="edit"
      establishmentId="e1"
      initial={fromDetail(card)}
      status={card.status}
      readOnly={false}
    />,
  );
  await autosave();
}

const lastSave = () => updateMock.mock.calls.at(-1)![1];

const uploaded = (url: string) => ({
  ok: true,
  media: { url, thumbnail_url: url, preview_url: url, public_id: '', file_type: 'image' },
});

/** Партнёр выбрал файлы в одном из трёх полей раздела. */
function pick(field: 'interior' | 'menu' | 'pdf', ...names: string[]) {
  const input = document.querySelectorAll('input[type="file"]')[['interior', 'menu', 'pdf'].indexOf(field)];
  fireEvent.change(input, { target: { files: names.map((name) => new File(['x'], name)) } });
}

/** Миниатюра фото: next/image заворачивает ссылку в адрес своего оптимизатора. */
function thumb(url: string): HTMLElement {
  const img = [...document.querySelectorAll('img')].find((i) =>
    i.getAttribute('src')!.includes(encodeURIComponent(url)),
  );
  if (!img) throw new Error(`нет миниатюры ${url}`);
  return img.parentElement as HTMLElement;
}
const removePhoto = (url: string) =>
  fireEvent.click(within(thumb(url)).getByRole('button', { name: 'Удалить фото' }));
const makeCover = (url: string) =>
  fireEvent.click(within(thumb(url)).getByRole('button', { name: 'Сделать обложкой' }));
const removePdf = (name: string) =>
  fireEvent.click(
    within(screen.getByText(name).parentElement as HTMLElement).getByRole('button', { name: 'Удалить PDF' }),
  );
const describeCard = (text: string) =>
  fireEvent.change(screen.getByLabelText('Описание'), { target: { value: text } });

beforeEach(() => {
  jest.useFakeTimers();
  for (const mock of [createMock, updateMock, loadMock, submitMock, uploadMock, attachMock]) mock.mockReset();
  updateMock.mockResolvedValue({ ok: true });
  localStorage.clear();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('А1 — с каждым сохранением уходят виденные файлы', () => {
  it('партнёр убрал файлы, с которыми форма открылась: они в виденных и не в списках', async () => {
    await openCard();

    removePhoto(TERRACE);
    removePhoto(MENU_1);
    removePdf('old.pdf');
    await autosave();

    expect(lastSave()).toMatchObject({
      interior_photos: [HALL],
      interior_photos_seen: [HALL, TERRACE],
      menu_photos: [MENU_2],
      menu_photos_seen: [MENU_1, MENU_2, MENU_PDF],
    });
  });

  it('добавил фото, сохранилось, убрал: оно в виденных и не в списке', async () => {
    await openCard();

    uploadMock.mockResolvedValueOnce(uploaded(NEW_HALL)).mockResolvedValueOnce(uploaded(NEW_MENU));
    pick('interior', 'hall.jpg');
    await tick();
    pick('menu', 'menu.jpg');
    await autosave();
    // С этим сохранением они уходят впервые — на сервере их ещё не видели.
    expect(lastSave()).toMatchObject({
      interior_photos: [HALL, TERRACE, NEW_HALL],
      interior_photos_seen: [HALL, TERRACE],
      menu_photos: [MENU_1, MENU_2, NEW_MENU, MENU_PDF],
      menu_photos_seen: [MENU_1, MENU_2, MENU_PDF],
    });

    removePhoto(NEW_HALL);
    removePhoto(NEW_MENU);
    await autosave();
    expect(lastSave()).toMatchObject({
      interior_photos: [HALL, TERRACE],
      interior_photos_seen: [HALL, TERRACE, NEW_HALL],
      menu_photos: [MENU_1, MENU_2, MENU_PDF],
      menu_photos_seen: [MENU_1, MENU_2, NEW_MENU, MENU_PDF],
    });
  });

  it('сохранение сорвалось: виденные прежние — фото, которое ушло с ним, среди них нет', async () => {
    await openCard();

    updateMock.mockResolvedValueOnce({ ok: false, code: 'NETWORK' });
    uploadMock.mockResolvedValueOnce(uploaded(NEW_MENU));
    pick('menu', 'menu.jpg');
    await autosave();
    expect(lastSave().menu_photos).toContain(NEW_MENU);

    removePhoto(NEW_MENU);
    removePhoto(MENU_1);
    await autosave();
    expect(lastSave()).toMatchObject({
      menu_photos: [MENU_2, MENU_PDF],
      menu_photos_seen: [MENU_1, MENU_2, MENU_PDF],
    });
  });

  it.each([
    ['прошло — в виденных и то, что ушло с ним', { ok: true }, [MENU_1, MENU_2, NEW_MENU, MENU_PDF]],
    ['сорвалось — виденные прежние', { ok: false, code: 'NETWORK' }, [MENU_1, MENU_2, MENU_PDF]],
  ])('второе сохранение ждёт первого, виденные считаются при отправке: первое %s', async (_name, answer, seen) => {
    await openCard();

    const first = deferred<unknown>();
    updateMock.mockReturnValueOnce(first.promise);
    uploadMock.mockResolvedValueOnce(uploaded(NEW_MENU));
    pick('menu', 'menu.jpg');
    await autosave(); // сохранение с новым фото идёт
    const under = updateMock.mock.calls.length;

    removePhoto(NEW_MENU);
    await autosave(); // его срок пришёл, но оно ждёт первого
    expect(updateMock).toHaveBeenCalledTimes(under);

    first.resolve(answer);
    await tick();
    expect(updateMock).toHaveBeenCalledTimes(under + 1);
    expect(lastSave()).toMatchObject({ menu_photos: [MENU_1, MENU_2, MENU_PDF], menu_photos_seen: seen });
  });

  it('форма ничего не знает о сервере (черновик из памяти браузера, проверка не дошла): виденных нет — пустые списки', async () => {
    localStorage.setItem('nirivio:wizard:new:u1', JSON.stringify({ form: fromDetail(onServer()), draftId: 'd1' }));
    loadMock.mockResolvedValue({ ok: false, code: 'NETWORK' });
    render(<EstablishmentWizard mode="create" />);
    await tick();

    removePhoto(MENU_1);
    await autosave();
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock.mock.calls[0][0]).toBe('d1');
    expect(lastSave()).toMatchObject({
      interior_photos: [HALL, TERRACE],
      interior_photos_seen: [],
      menu_photos: [MENU_2, MENU_PDF],
      menu_photos_seen: [],
    });

    // Сохранилось — теперь знает: виденные — то, что ушло.
    removePhoto(MENU_2);
    await autosave();
    expect(lastSave()).toMatchObject({
      interior_photos_seen: [HALL, TERRACE],
      menu_photos: [MENU_PDF],
      menu_photos_seen: [MENU_2, MENU_PDF],
    });
  });

  it('черновик, который сервер отдал: виденные — его файлы, а не копия из браузера', async () => {
    localStorage.setItem('nirivio:wizard:new:u1', JSON.stringify({ form: fromDetail(onServer()), draftId: 'd1' }));
    loadMock.mockResolvedValue({
      ok: true,
      establishment: onServer({ status: 'draft', interior_photos: [HALL], menu_photos: [MENU_2] }),
    });
    render(<EstablishmentWizard mode="create" />);
    await tick();

    removePhoto(MENU_2);
    await autosave();
    expect(lastSave()).toMatchObject({
      interior_photos: [HALL],
      interior_photos_seen: [HALL],
      menu_photos: [],
      menu_photos_seen: [MENU_2],
    });
  });

  it('мастер создания: файлы ушли с созданием черновика; убрал их — они в виденных и не в списках', async () => {
    // Форма пока только в браузере: карточки на сервере ещё нет.
    const form = fromDetail(onServer({ interior_photos: [], menu_photos: [], primary_photo: null }));
    localStorage.setItem('nirivio:wizard:new:u1', JSON.stringify({ form, draftId: null }));
    createMock.mockResolvedValue({ ok: true, id: 'd1', user: null });
    render(<EstablishmentWizard mode="create" />);
    await tick();

    uploadMock
      .mockResolvedValueOnce(uploaded(NEW_HALL))
      .mockResolvedValueOnce(uploaded(NEW_MENU))
      .mockResolvedValueOnce(uploaded(NEW_PDF));
    pick('interior', 'hall.jpg');
    await tick();
    pick('menu', 'menu.jpg');
    await tick();
    pick('pdf', 'меню.pdf');
    await autosave();
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createMock.mock.calls[0][0]).toMatchObject({
      interior_photos: [NEW_HALL],
      menu_photos: [NEW_MENU],
      menu_pdfs: [{ url: NEW_PDF }],
    });
    expect(updateMock).not.toHaveBeenCalled();

    removePhoto(NEW_HALL);
    removePhoto(NEW_MENU);
    removePdf('меню.pdf');
    await autosave();
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock.mock.calls[0][0]).toBe('d1');
    expect(lastSave()).toMatchObject({
      interior_photos: [],
      interior_photos_seen: [NEW_HALL],
      menu_photos: [],
      menu_photos_seen: [NEW_MENU, NEW_PDF],
    });
  });

  it('отправка на модерацию тоже называет виденные', async () => {
    submitMock.mockResolvedValue({ ok: true });
    const hall = [HALL, TERRACE, at('a.jpg'), at('b.jpg'), at('c.jpg'), at('d.jpg')];
    await openCard({ status: 'draft', interior_photos: hall });

    removePhoto(at('d.jpg'));
    removePhoto(MENU_1);
    updateMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /модерацию/ }));
    await tick();

    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(lastSave()).toMatchObject({
      interior_photos: hall.slice(0, 5),
      interior_photos_seen: hall,
      menu_photos: [MENU_2, MENU_PDF],
      menu_photos_seen: [MENU_1, MENU_2, MENU_PDF],
    });
  });

  it('сохранение перед отправкой на модерацию прошло, сама отправка отказала: ушедшие с ним файлы — уже виденные', async () => {
    const hall = [HALL, TERRACE, at('a.jpg'), at('b.jpg'), at('c.jpg')];
    await openCard({ status: 'draft', interior_photos: hall });

    uploadMock.mockResolvedValueOnce(uploaded(NEW_HALL)).mockResolvedValueOnce(uploaded(NEW_MENU));
    pick('interior', 'hall.jpg');
    await tick();
    pick('menu', 'menu.jpg');
    await tick();
    // Нажали «отправить» раньше, чем форма сохранилась сама: новые фото уходят с отправкой.
    updateMock.mockClear();
    submitMock.mockResolvedValue({ ok: false, code: 'NETWORK' });
    fireEvent.click(screen.getByRole('button', { name: /модерацию/ }));
    await tick();
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(lastSave()).toMatchObject({
      interior_photos: [...hall, NEW_HALL],
      interior_photos_seen: hall,
      menu_photos: [MENU_1, MENU_2, NEW_MENU, MENU_PDF],
      menu_photos_seen: [MENU_1, MENU_2, MENU_PDF],
    });
    expect(submitMock).toHaveBeenCalledTimes(1);

    removePhoto(NEW_HALL);
    removePhoto(NEW_MENU);
    await autosave();
    expect(updateMock).toHaveBeenCalledTimes(2);
    expect(lastSave()).toMatchObject({
      interior_photos: hall,
      interior_photos_seen: [...hall, NEW_HALL],
      menu_photos: [MENU_1, MENU_2, MENU_PDF],
      menu_photos_seen: [MENU_1, MENU_2, NEW_MENU, MENU_PDF],
    });
  });

  it('форма открыта без правок: нового для сервера нет — страница гостя не сбрасывается', async () => {
    await openCard();

    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock.mock.calls[0][3]).toEqual({ drop: false });
    expect(lastSave()).toMatchObject({
      interior_photos_seen: [HALL, TERRACE],
      menu_photos_seen: [MENU_1, MENU_2, MENU_PDF],
    });

    // Одно убранное фото — уже новое.
    removePhoto(TERRACE);
    await autosave();
    expect(updateMock.mock.calls.at(-1)![3]).toEqual({ drop: true });
  });
});

describe('А2 — PDF, приложенный при правке, виден сразу', () => {
  it('приложил и убрал, пока форма ещё не сохранялась: он в виденных и не в списке', async () => {
    await openCard({ menu_photos: [MENU_1] });

    attachMock.mockResolvedValueOnce(uploaded(NEW_PDF));
    pick('pdf', 'меню.pdf');
    await tick();
    expect(attachMock).toHaveBeenCalledWith(expect.any(File), 'e1', 'menu');

    removePdf('меню.pdf');
    await autosave();
    expect(lastSave()).toMatchObject({ menu_photos: [MENU_1], menu_photos_seen: [MENU_1, NEW_PDF] });

    // Сервер его удалил — больше он нигде не назван.
    describeCard('Новое описание');
    await autosave();
    expect(lastSave()).toMatchObject({ menu_photos: [MENU_1], menu_photos_seen: [MENU_1] });
  });

  it('оставил: он и в списке, и в виденных; страница гостя сбрасывается — сама загрузка её не сбросила', async () => {
    await openCard({ menu_photos: [MENU_1] });

    attachMock.mockResolvedValueOnce(uploaded(NEW_PDF));
    pick('pdf', 'меню.pdf');
    await autosave();
    expect(lastSave()).toMatchObject({ menu_photos: [MENU_1, NEW_PDF], menu_photos_seen: [MENU_1, NEW_PDF] });
    expect(updateMock.mock.calls.at(-1)![3]).toEqual({ drop: true });
  });

  it('приложил, пока шло сохранение: удачное сохранение не делает его невиденным', async () => {
    await openCard({ menu_photos: [MENU_1] });

    const first = deferred<unknown>();
    updateMock.mockReturnValueOnce(first.promise);
    describeCard('Новое описание');
    await autosave(); // сохранение без PDF идёт
    attachMock.mockResolvedValueOnce(uploaded(NEW_PDF));
    pick('pdf', 'меню.pdf');
    await tick();
    first.resolve({ ok: true });
    await tick();

    removePdf('меню.pdf');
    await autosave();
    expect(lastSave()).toMatchObject({ menu_photos: [MENU_1], menu_photos_seen: [MENU_1, NEW_PDF] });
  });

  it('сохранение с ним сорвалось: он всё равно виден', async () => {
    await openCard({ menu_photos: [MENU_1] });

    attachMock.mockResolvedValueOnce(uploaded(NEW_PDF));
    updateMock.mockResolvedValueOnce({ ok: false, code: 'NETWORK' });
    pick('pdf', 'меню.pdf');
    await autosave();
    removePdf('меню.pdf');
    await autosave();
    expect(lastSave()).toMatchObject({ menu_photos: [MENU_1], menu_photos_seen: [MENU_1, NEW_PDF] });
  });

  it('сохранение успело между концом загрузки и появлением PDF в форме: он не назван ни виденным, ни в списке — иначе сервер его удалит', async () => {
    await openCard({ menu_photos: [MENU_1] });

    const up = deferred<unknown>();
    attachMock.mockReturnValueOnce(up.promise);
    pick('pdf', 'меню.pdf');
    describeCard('Новое описание');
    await tick(); // срок сохранения пошёл
    const before = updateMock.mock.calls.length;
    await act(async () => {
      up.resolve(uploaded(NEW_PDF));
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
      // PDF приложен, форма его приняла, но React ещё не отрисовал её.
      jest.advanceTimersByTime(800);
      expect(updateMock).toHaveBeenCalledTimes(before + 1);
    });
    expect(updateMock.mock.calls[before][1]).toMatchObject({
      description: 'Новое описание',
      menu_photos: [MENU_1],
      menu_photos_seen: [MENU_1],
    });

    await autosave();
    expect(lastSave()).toMatchObject({ menu_photos: [MENU_1, NEW_PDF], menu_photos_seen: [MENU_1, NEW_PDF] });
  });

  it('в мастере создания PDF лежит во временной папке, на карточке его ещё нет: виденным не назван — иначе сервер его не добавит', async () => {
    localStorage.setItem('nirivio:wizard:new:u1', JSON.stringify({ form: fromDetail(onServer()), draftId: 'd1' }));
    loadMock.mockResolvedValue({ ok: true, establishment: onServer({ status: 'draft', menu_photos: [MENU_1] }) });
    render(<EstablishmentWizard mode="create" />);
    await tick();

    uploadMock.mockResolvedValueOnce(uploaded(NEW_PDF));
    pick('pdf', 'меню.pdf');
    await autosave();
    expect(attachMock).not.toHaveBeenCalled();
    expect(lastSave()).toMatchObject({ menu_photos: [MENU_1, NEW_PDF], menu_photos_seen: [MENU_1] });
  });

  it('загрузка PDF сорвалась: виденным он не назван', async () => {
    await openCard({ menu_photos: [MENU_1] });

    attachMock.mockResolvedValueOnce({ ok: false, message: 'Не удалось загрузить файл. Проверьте подключение.' });
    pick('pdf', 'меню.pdf');
    await tick();
    describeCard('Новое описание');
    await autosave();
    expect(lastSave()).toMatchObject({ menu_photos: [MENU_1], menu_photos_seen: [MENU_1] });
  });
});

describe('А3 — обложка уходит, только если её сменили', () => {
  it('не меняли — её в сохранении нет; сменили — уходит новая, и только с этим сохранением', async () => {
    await openCard();
    expect('primary_photo' in lastSave()).toBe(false);

    describeCard('Новое описание');
    await autosave();
    expect(lastSave().description).toBe('Новое описание');
    expect('primary_photo' in lastSave()).toBe(false);

    makeCover(TERRACE);
    await autosave();
    expect(lastSave().primary_photo).toBe(TERRACE);

    describeCard('Ещё описание');
    await autosave();
    expect(lastSave().description).toBe('Ещё описание');
    expect('primary_photo' in lastSave()).toBe(false);
  });

  it('сохранение с новой обложкой сорвалось — следующее шлёт её снова', async () => {
    await openCard();

    updateMock.mockResolvedValueOnce({ ok: false, code: 'NETWORK' });
    makeCover(TERRACE);
    await autosave();
    describeCard('Новое описание');
    await autosave();
    expect(lastSave()).toMatchObject({ description: 'Новое описание', primary_photo: TERRACE });
  });

  it('убрали фото-обложку — уходит та, что встала вместо неё', async () => {
    await openCard();

    removePhoto(HALL);
    await autosave();
    expect(lastSave()).toMatchObject({ interior_photos: [TERRACE], primary_photo: TERRACE });
  });

  it('первое фото карточки без фото стало обложкой — уходит', async () => {
    await openCard({ interior_photos: [], primary_photo: null });

    uploadMock.mockResolvedValueOnce(uploaded(NEW_HALL));
    pick('interior', 'hall.jpg');
    await autosave();
    expect(lastSave()).toMatchObject({ interior_photos: [NEW_HALL], primary_photo: NEW_HALL });
  });

  it('черновик из памяти браузера, проверка не дошла до сервера: его обложка не уходит, смененная — уходит', async () => {
    localStorage.setItem('nirivio:wizard:new:u1', JSON.stringify({ form: fromDetail(onServer()), draftId: 'd1' }));
    loadMock.mockResolvedValue({ ok: false, code: 'NETWORK' });
    render(<EstablishmentWizard mode="create" />);
    await tick();

    updateMock.mockResolvedValueOnce({ ok: false, code: 'NETWORK' });
    describeCard('Новое описание');
    await autosave();
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect('primary_photo' in lastSave()).toBe(false);

    makeCover(TERRACE);
    await autosave();
    expect(lastSave().primary_photo).toBe(TERRACE);
  });
});

describe('А4 — не больше 20 фото меню', () => {
  const photos = (n: number) => Array.from({ length: n }, (_, i) => at(`dish-${i + 1}.jpg`));
  const LIMIT = 'Достигнут лимит — максимум 20 фото.';

  it('в карточке их уже 25: она открывается и сохраняется со всеми, 26-е не добавить', async () => {
    await openCard({ menu_photos: photos(25) });
    expect(screen.getByText('Фото меню — 25/20')).toBeInTheDocument();
    expect(lastSave().menu_photos).toEqual(photos(25));

    pick('menu', 'ещё.jpg');
    await tick();
    expect(screen.getByText(LIMIT)).toBeInTheDocument();
    expect(uploadMock).not.toHaveBeenCalled();

    describeCard('Новое описание');
    await autosave();
    expect(lastSave()).toMatchObject({ description: 'Новое описание', menu_photos: photos(25) });
  });

  it('их 19: из двух выбранных добавляется одно', async () => {
    await openCard({ menu_photos: photos(19) });
    expect(screen.getByText('Фото меню — 19/20')).toBeInTheDocument();

    uploadMock.mockResolvedValue(uploaded(NEW_MENU));
    pick('menu', 'a.jpg', 'b.jpg');
    await autosave();
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(lastSave().menu_photos).toEqual([...photos(19), NEW_MENU]);
    expect(screen.getByText(LIMIT)).toBeInTheDocument();
  });

  it('фото заведения — по-прежнему до 30', async () => {
    await openCard({ interior_photos: photos(20), primary_photo: { url: photos(1)[0], thumbnail_url: null } });

    uploadMock.mockResolvedValueOnce(uploaded(NEW_HALL));
    pick('interior', 'hall.jpg');
    await autosave();
    expect(screen.getByText('Фото заведения — 21/30')).toBeInTheDocument();
    expect(lastSave().interior_photos).toEqual([...photos(20), NEW_HALL]);
  });
});

describe('А6 — убранное, пока грузилось другое, не возвращается', () => {
  /** Партнёр выбрал файл, загрузка идёт; закончить её — `up.resolve(uploaded(…))`. */
  async function startUpload(field: 'interior' | 'menu' | 'pdf') {
    const up = deferred<unknown>();
    (field === 'pdf' ? attachMock : uploadMock).mockReturnValueOnce(up.promise);
    pick(field, field === 'pdf' ? 'новое.pdf' : 'new.jpg');
    await tick();
    return up;
  }

  it('фото заведения', async () => {
    await openCard();

    const up = await startUpload('interior');
    removePhoto(TERRACE);
    up.resolve(uploaded(NEW_HALL));
    await autosave();
    expect(lastSave().interior_photos).toEqual([HALL, NEW_HALL]);
    expect(screen.getByText('Фото заведения — 2/30')).toBeInTheDocument();
  });

  it('фото меню', async () => {
    await openCard();

    const up = await startUpload('menu');
    removePhoto(MENU_1);
    up.resolve(uploaded(NEW_MENU));
    await autosave();
    expect(lastSave().menu_photos).toEqual([MENU_2, NEW_MENU, MENU_PDF]);
  });

  it('PDF меню', async () => {
    await openCard();

    const up = await startUpload('pdf');
    removePdf('old.pdf');
    up.resolve(uploaded(NEW_PDF));
    await autosave();
    expect(lastSave().menu_photos).toEqual([MENU_1, MENU_2, NEW_PDF]);
    expect(screen.queryByText('old.pdf')).not.toBeInTheDocument();
  });

  it('обложка, которую сменили', async () => {
    await openCard();

    const up = await startUpload('interior');
    makeCover(TERRACE);
    up.resolve(uploaded(NEW_HALL));
    await autosave();
    expect(lastSave()).toMatchObject({ interior_photos: [HALL, TERRACE, NEW_HALL], primary_photo: TERRACE });
  });

  it('обложка, чьё фото убрали', async () => {
    await openCard();

    const up = await startUpload('interior');
    removePhoto(HALL);
    up.resolve(uploaded(NEW_HALL));
    await autosave();
    expect(lastSave()).toMatchObject({ interior_photos: [TERRACE, NEW_HALL], primary_photo: TERRACE });
  });

  it('убрали все фото заведения: остаётся загруженное, оно и обложка', async () => {
    await openCard();

    const up = await startUpload('interior');
    removePhoto(HALL);
    removePhoto(TERRACE);
    up.resolve(uploaded(NEW_HALL));
    await autosave();
    expect(lastSave()).toMatchObject({ interior_photos: [NEW_HALL], primary_photo: NEW_HALL });
  });

  it.each([
    ['фото заведения', 'interior', NEW_HALL, () => removePhoto(TERRACE), { interior_photos: [HALL, NEW_HALL] }],
    ['фото меню', 'menu', NEW_MENU, () => removePhoto(MENU_1), { menu_photos: [MENU_2, NEW_MENU, MENU_PDF] }],
    ['PDF меню', 'pdf', NEW_PDF, () => removePdf('old.pdf'), { menu_photos: [MENU_1, MENU_2, NEW_PDF] }],
  ] as const)('убирают в тот миг, когда загрузка кончилась, — загруженное не пропадает: %s', async (_name, field, url, remove, sent) => {
    await openCard();

    const up = await startUpload(field);
    await act(async () => {
      up.resolve(uploaded(url));
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
      // Форма файл приняла, на экране его ещё нет — и партнёр жмёт крестик у другого.
      remove();
    });
    await autosave();
    expect(lastSave()).toMatchObject(sent);
  });

  it('убранное успело сохраниться, пока шла загрузка, — и всё равно не возвращается', async () => {
    await openCard();

    const up = await startUpload('menu');
    removePhoto(MENU_1);
    await autosave();
    expect(lastSave().menu_photos).toEqual([MENU_2, MENU_PDF]);
    up.resolve(uploaded(NEW_MENU));
    await autosave();
    expect(lastSave().menu_photos).toEqual([MENU_2, NEW_MENU, MENU_PDF]);
  });
});
