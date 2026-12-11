/**
 * @jest-environment node
 */
/**
 * The bound of the card form's body (part Б of «Кабинет партнёра на сайте»,
 * finding 4 of part 1). The save and the create Route Handlers read a body no
 * further than MAX_CARD_FORM_BODY_BYTES (lib/partner/request-body.ts); it must
 * hold the largest body the real form can send, with room.
 *
 * The body is built as the form builds it — its own serializers
 * (lib/partner/form toCreatePayload, toUpdatePayload) and the client's
 * JSON.stringify (lib/partner/client postPartner) — from a form with every
 * media slot taken (MEDIA_LIMITS, MAX_MENU_PDFS) — in a save, every one of
 * them with a file other than the server holds: both the new and the old links
 * go (V5, the `…_seen` lists) — and every text at the length
 * the server takes (backend validators/establishmentValidation.js: name 255,
 * description 2000, address 500, website 255; the e-mail 254 — RFC 5321; a
 * PDF's file name 255), each character the costliest JSON can make of it (a
 * control character, written «\u0001» — 6 bytes), each link 512 bytes (a link
 * an upload gives is ≈ 155:
 * https://res.cloudinary.com/<cloud>/image/upload/v<10 digits>/establishments/temp/<uuid>/<type>/<id>.<ext>).
 * A new field of the form (its keys are pinned below) or a higher media cap
 * that eats the room turns this red: the bound is revisited then, rather than
 * a partner's save refused.
 */
import {
  ATTRIBUTE_KEYS,
  CATEGORIES,
  CITY_CENTER,
  CUISINES,
  DAY_KEYS,
  MAX_CATEGORIES,
  MAX_CUISINES,
  MAX_MENU_PDFS,
  MEDIA_LIMITS,
} from '@/lib/partner/constants';
import { emptyForm, toCreatePayload, toUpdatePayload, type WizardFormState } from '@/lib/partner/form';
import { MAX_CARD_FORM_BODY_BYTES } from '@/lib/partner/request-body';

/**
 * How many times the costliest body the bound holds. Four until V5: the links
 * of a save doubled, and three is room enough — a form cannot go past the
 * lengths and the caps above, only a card kept over a media cap can.
 */
const ROOM = 3;

const longest = (list: readonly string[], n: number) => [...list].sort((a, b) => b.length - a.length).slice(0, n);

/** The body's bytes as the client sends it (postPartner: JSON.stringify, UTF-8). */
const bytesOf = (payload: unknown) => new TextEncoder().encode(JSON.stringify(payload)).byteLength;

/**
 * A form at the server's limits; `char` — what every text is written in,
 * `linkLength` — each media link; `files` — whose links: two sets share none.
 */
function largestForm(char: string, linkLength: number, files = 'new'): WizardFormState {
  const text = (n: number) => char.repeat(n);
  const link = (kind: string, i: number) => {
    const head = `https://res.cloudinary.com/cloud/image/upload/v1764400000/establishments/temp/${'0'.repeat(36)}/${kind}/${files}-${i}-`;
    return `${head}${'x'.repeat(Math.max(0, linkLength - head.length - 4))}.jpg`;
  };
  const form = emptyForm();
  for (const day of DAY_KEYS) form.workingHours[day] = { isOpen: true, open: '00:00', close: '23:59' };
  const interior = Array.from({ length: MEDIA_LIMITS.interior }, (_, i) => ({ url: link('interior', i) }));
  return {
    ...form,
    categories: longest(CATEGORIES, MAX_CATEGORIES),
    cuisines: longest(CUISINES, MAX_CUISINES),
    name: text(255),
    description: text(2000),
    phone: '+375291234567',
    email: `${text(64)}@${text(185)}.${text(3)}`,
    website: `https://a.by/${text(255 - 'https://a.by/'.length)}`,
    priceRange: '$$$',
    attributes: [...ATTRIBUTE_KEYS],
    interiorPhotos: interior,
    menuPhotos: Array.from({ length: MEDIA_LIMITS.menu }, (_, i) => ({ url: link('menu', i) })),
    menuPdfs: Array.from({ length: MAX_MENU_PDFS }, (_, i) => ({
      url: link('menu_pdf', i),
      thumbnail_url: link('menu_pdf_thumb', i),
      preview_url: link('menu_pdf_preview', i),
      file_name: text(255),
    })),
    // Attached and taken off the list again; a pair more costs a kilobyte.
    attachedPdfUrls: Array.from({ length: MAX_MENU_PDFS }, (_, i) => link('attached', i)),
    primaryPhotoUrl: interior[0].url,
    city: longest(Object.keys(CITY_CENTER), 1)[0],
    // street + ', ' + building = 500, the address column
    street: text(490),
    building: text(8),
    latitude: 53.92512345678901,
    longitude: 27.57512345678901,
  };
}

describe('the card form\'s body fits the routes\' bound with room (part Б, finding 4)', () => {
  const costliest = largestForm(String.fromCharCode(1), 512);
  /** What the server holds before the save: the same card, with other files. */
  const replaced = largestForm(String.fromCharCode(1), 512, 'old');

  it('the costliest form is what the server would take: every field is sent, at its length', () => {
    // Every field of the form is measured: a new one fails here until
    // largestForm gives it its largest value (Phase 3.5, regular LOW-4).
    expect(Object.keys(emptyForm()).sort()).toEqual([
      'attachedPdfUrls',
      'attributes',
      'building',
      'categories',
      'city',
      'cuisines',
      'description',
      'email',
      'interiorPhotos',
      'latitude',
      'longitude',
      'menuPdfs',
      'menuPhotos',
      'name',
      'phone',
      'priceRange',
      'primaryPhotoUrl',
      'street',
      'website',
      'workingHours',
    ]);
    const create = toCreatePayload(costliest);
    expect(create.name).toHaveLength(255);
    expect(create.description).toHaveLength(2000);
    expect(create.address).toHaveLength(500);
    expect(create.email).toHaveLength(254);
    expect(create.website).toHaveLength(255);
    expect(create.phone).toBe('+375291234567');
    expect(create.interior_photos).toHaveLength(MEDIA_LIMITS.interior);
    expect(create.menu_photos).toHaveLength(MEDIA_LIMITS.menu);
    expect(create.menu_pdfs).toHaveLength(MAX_MENU_PDFS);
    expect(Object.keys(create.attributes ?? {})).toHaveLength(ATTRIBUTE_KEYS.length);
    const update = toUpdatePayload(costliest, replaced);
    expect(update.interior_photos).toHaveLength(MEDIA_LIMITS.interior);
    expect(update.interior_photos_seen).toHaveLength(MEDIA_LIMITS.interior);
    expect(update.menu_photos).toHaveLength(MEDIA_LIMITS.menu + MAX_MENU_PDFS);
    expect(update.menu_photos_seen).toHaveLength(MEDIA_LIMITS.menu + 2 * MAX_MENU_PDFS);
    expect(update.primary_photo).toHaveLength(512);
    expect(update.working_hours).toBeDefined();
    // No link of the save is measured in place of another: all are sent, each once.
    const links = [update.interior_photos, update.interior_photos_seen, update.menu_photos, update.menu_photos_seen].flat();
    expect(new Set(links).size).toBe(links.length);
  });

  it.each([
    ['create', () => toCreatePayload(costliest)],
    ['save', () => toUpdatePayload(costliest, replaced)],
  ])('the %s: three times the costliest body fits', (_kind, build) => {
    expect(bytesOf(build()) * ROOM).toBeLessThanOrEqual(MAX_CARD_FORM_BODY_BYTES);
  });
});
