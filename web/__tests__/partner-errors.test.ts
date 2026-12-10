/**
 * Partner error-code russification guard (CAT-C-3.x — cabinet create-flow
 * hardening, B1). errors.ts maps backend AppError codes → Russian; a code the
 * backend actually throws but errors.ts omits degrades SILENTLY to the neutral
 * fallback, so the partner flies blind. That is exactly the
 * COORDINATES_CITY_MISMATCH / DUPLICATE_ESTABLISHMENT drift that masked the
 * cabinet create-flow failures. This pins the codes the cabinet surfaces so a
 * future backend addition can't regress unnoticed.
 *
 * Source of truth: backend/src/services/establishmentService.js AppError codes on
 * the create / update / submit / delete paths (manual cross-target sync — no shared
 * package, per constants.ts).
 */
import { messageForEstablishmentError, refusalMessage } from '@/lib/partner/errors';

// Codes establishmentService throws on create/update/submit/delete that reach the
// cabinet UI — each MUST map to a specific message (not the neutral fallback).
const CABINET_CODES = [
  'INVALID_CITY',
  'INVALID_CATEGORIES_LENGTH',
  'INVALID_CATEGORY_VALUE',
  'INVALID_CUISINES_LENGTH',
  'INVALID_CUISINE_VALUE',
  'INVALID_LATITUDE',
  'INVALID_LONGITUDE',
  'COORDINATES_CITY_MISMATCH',
  'MEDIA_LIMIT_EXCEEDED',
  'INVALID_FILE_TYPE',
  'MEDIA_URL_NOT_OWNED',
  'DUPLICATE_ESTABLISHMENT',
  'CONSTRAINT_VIOLATION',
  'FORBIDDEN',
  'ESTABLISHMENT_SUSPENDED',
  'ESTABLISHMENT_NOT_FOUND',
  'ESTABLISHMENT_NOT_DELETABLE',
  'INVALID_STATUS_FOR_SUBMISSION',
  'INCOMPLETE_ESTABLISHMENT',
  'WORKING_HOURS_INCOMPLETE',
  // Added 18.10.2026 (сверка находок тестировщика с сайтом, С5): the upload
  // to a card answers the PDF limit and a wrong media type in English, and a
  // moderator's suspension refuses «Возобновить».
  'PDF_LIMIT_EXCEEDED',
  'INVALID_MEDIA_TYPE',
  'ADMIN_SUSPENDED',
  'SLUG_COLLISION',
  'RATE_LIMIT_EXCEEDED',
  // Not establishmentService's: thrown by the web layer itself (authedFetch,
  // the media proxy) — they reach the same cabinet UI.
  'NO_SESSION',
  'SESSION_REFRESH_UNAVAILABLE',
  // Part 1 of «Кабинет партнёра на сайте» (23.11.2026): the card's menu, its
  // restart and the pause. The server's texts of the menu codes were English
  // until thread Н8 (PR #228); a refusal without a Russian text still needs
  // the site's own.
  'NO_PDF_MENUS', // retryOcr: no menu files
  'NOTHING_TO_RECOGNIZE', // retryOcr: every menu file recognised (409, thread Н8 — part Б)
  'MENU_ITEM_NOT_FOUND', // updateMenuItem: gone, hidden by the moderator, or not the partner's
  'INVALID_PRICE', // updateMenuItem
  'NO_FIELDS_TO_UPDATE', // updateMenuItem
  'INVALID_FORMAT', // errorHandler: a menu item id that is not a UUID (22P02)
  'OCR_RESTART_FAILED', // retryOcr: every queuing failed
  'INVALID_STATUS_TRANSITION', // suspendEstablishment: not published
  'CSRF', // the cabinet's own same-origin guard (lib/partner/same-origin.ts)
  'PAYLOAD_TOO_LARGE', // a body over its bound: the menu line's edit (16 KB), the form's save and create (256 KB, part Б)
  'NETWORK', // a request that failed on its way, and a body not here in 15 s (lib/partner/request-body.ts)
];

const FALLBACK = 'Не удалось выполнить запрос. Попробуйте позже.';

describe('messageForEstablishmentError — cabinet code coverage (B1 anti-drift)', () => {
  it.each(CABINET_CODES)('maps %s to a specific message', (code) => {
    const msg = messageForEstablishmentError(code);
    expect(msg).not.toBe(FALLBACK);
    expect(msg.length).toBeGreaterThan(0);
  });

  it('falls back to the neutral message for an unknown / missing code', () => {
    expect(messageForEstablishmentError('SOME_FUTURE_CODE')).toBe(FALLBACK);
    expect(messageForEstablishmentError(undefined)).toBe(FALLBACK);
  });

  it('media link not from the partner\'s own uploads — the Coordinator decision of 06.10.2026, same words as the server', () => {
    expect(messageForEstablishmentError('MEDIA_URL_NOT_OWNED')).toBe(
      'Одно из фото или файлов меню загружено не с этой учётной записи. Удалите его и загрузите заново.',
    );
  });

  it('refusal to delete — the Coordinator decision text of 01.10.2026, same as the server and mobile', () => {
    expect(messageForEstablishmentError('ESTABLISHMENT_NOT_DELETABLE')).toBe(
      'Удалить можно только черновик или отклонённую карточку, которая ещё не была на сайте. Чтобы убрать эту карточку, напишите в поддержку.',
    );
  });
});

describe('T4 and T7б are the site\'s own words, a Russian text of the server notwithstanding (part 1, Trunk\'s queue б)', () => {
  it.each([
    ['NO_PDF_MENUS', 'Сначала загрузите файлы меню.', 'Сначала добавьте фото меню или PDF в разделе «Фотографии и меню».'],
    ['MENU_ITEM_NOT_FOUND', 'Позиция меню не найдена.', 'Позиция не найдена — возможно, меню распознано заново. Список обновлён.'],
  ])('%s with the server\'s «%s» → the site\'s T-text', (code, serverText, siteText) => {
    expect(refusalMessage({ code, message: serverText })).toBe(siteText);
    expect(refusalMessage({ code })).toBe(siteText);
  });

  it('another code still reads the server\'s Russian text first', () => {
    expect(
      refusalMessage({ code: 'INVALID_STATUS_TRANSITION', message: 'Приостановить можно только опубликованное заведение.' }),
    ).toBe('Приостановить можно только опубликованное заведение.');
  });
});

describe('NOTHING_TO_RECOGNIZE — the server\'s text, approved by the Coordinator 23.11.2026, 21:02:03Z (part Б)', () => {
  // backend constants/partnerSectionRefusals.js MENU_RECOGNITION_REFUSALS.nothingToRecognize
  const SERVER_TEXT =
    'Все файлы меню уже распознаны. Чтобы распознать файл заново, удалите его и загрузите ещё раз.';

  it('the partner reads the server\'s text as it came — a new wording of it too, not the site\'s copy', () => {
    const reworded = 'Все файлы меню уже распознаны. Чтобы перечитать файл, удалите его и загрузите снова.';
    expect(refusalMessage({ code: 'NOTHING_TO_RECOGNIZE', message: reworded })).toBe(reworded);
    expect(refusalMessage({ code: 'NOTHING_TO_RECOGNIZE', message: SERVER_TEXT })).toBe(SERVER_TEXT);
  });

  it('a refusal that came without it reads the same words', () => {
    expect(refusalMessage({ code: 'NOTHING_TO_RECOGNIZE' })).toBe(SERVER_TEXT);
  });
});
