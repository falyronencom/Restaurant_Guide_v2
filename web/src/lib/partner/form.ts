/**
 * Wizard client model + payload builders (Phase C Slice 1, Segment B).
 *
 * `WizardFormState` is the single client-side representation shared by every
 * wizard section, the sticky sidebar, the completeness mirror, and the E1 gate.
 * `toCreatePayload` / `toUpdatePayload` are the web analog of mobile's
 * partner_registration.dart toJson — the one place form state becomes a backend
 * contract. Edit-mode hydration (`fromDetail`) lands in Commit 4 alongside the
 * media image/PDF separation it needs.
 */

import type {
  CreateEstablishmentPayload,
  DayHours,
  PartnerEstablishmentDetail,
  UpdateEstablishmentPayload,
  WorkingHoursPayload,
} from '@/lib/api/types';
import {
  ATTRIBUTE_KEYS,
  CITY_CENTER,
  DAY_KEYS,
  DEFAULT_CITY_CENTER,
  type DayKey,
} from '@/lib/partner/constants';
import { contactValue } from '@/lib/partner/contacts';
import { incompleteDays } from '@/lib/partner/validation';
import { parseDayHours } from '@/lib/working-hours';

/** An uploaded establishment/menu photo (temp-upload result, minus PDF fields). */
export type WizardPhoto = {
  url: string;
  thumbnail_url?: string;
  preview_url?: string;
};

/** An uploaded menu PDF (temp-upload result + file_name supplied by the client). */
export type WizardPdf = {
  url: string;
  thumbnail_url: string;
  preview_url: string;
  file_name: string;
};

/** Per-day hours as edited in the form (separate from the wire DayHours shape). */
export type DayHoursForm = {
  isOpen: boolean;
  open: string; // 'HH:MM'
  close: string; // 'HH:MM'
};

export type WizardFormState = {
  // Classification
  categories: string[]; // Cyrillic canon, ≤ MAX_CATEGORIES
  cuisines: string[]; // Cyrillic canon, ≤ MAX_CUISINES
  // Basic
  name: string;
  description: string;
  phone: string;
  email: string;
  website: string;
  priceRange: string; // '' | '$' | '$$' | '$$$'
  attributes: string[]; // selected attribute keys (subset of ATTRIBUTE_KEYS)
  // Media
  interiorPhotos: WizardPhoto[]; // type=interior
  menuPhotos: WizardPhoto[]; // type=menu (image)
  menuPdfs: WizardPdf[]; // type=menu (pdf), ≤ MAX_MENU_PDFS
  /** The PDFs this form put on the card past its saves (edit: POST /:id/media):
   *  the server has them from that minute — also once off the list above. */
  attachedPdfUrls: string[];
  primaryPhotoUrl: string | null; // chosen from interiorPhotos
  // Address
  city: string;
  street: string;
  building: string;
  latitude: number | null;
  longitude: number | null;
  // Hours
  workingHours: Record<DayKey, DayHoursForm>;
};

/** A pristine wizard state — all days closed (no silent defaults, Q10). */
export function emptyForm(): WizardFormState {
  const workingHours = {} as Record<DayKey, DayHoursForm>;
  for (const day of DAY_KEYS) {
    workingHours[day] = { isOpen: false, open: '', close: '' };
  }
  return {
    categories: [],
    cuisines: [],
    name: '',
    description: '',
    phone: '',
    email: '',
    website: '',
    priceRange: '',
    attributes: [],
    interiorPhotos: [],
    menuPhotos: [],
    menuPdfs: [],
    attachedPdfUrls: [],
    primaryPhotoUrl: null,
    city: '',
    street: '',
    building: '',
    latitude: null,
    longitude: null,
    workingHours,
  };
}

/** Join street + building into the single backend `address` string. */
export function buildAddress(form: WizardFormState): string {
  return [form.street.trim(), form.building.trim()].filter(Boolean).join(', ');
}

function buildWorkingHours(form: WizardFormState): WorkingHoursPayload {
  const wh: WorkingHoursPayload = {};
  for (const day of DAY_KEYS) {
    const d = form.workingHours[day];
    wh[day] = d.isOpen
      ? ({ is_open: true, open: d.open, close: d.close } satisfies DayHours)
      : ({ is_open: false } satisfies DayHours);
  }
  return wh;
}

function selectedAttributes(form: WizardFormState): Record<string, boolean> {
  const attrs: Record<string, boolean> = {};
  for (const key of form.attributes) attrs[key] = true;
  return attrs;
}

/**
 * Build the create payload. lat/lng fall back to the city-center assist
 * (Decision 5) when the partner has not geocoded/hand-edited. Optional fields are
 * omitted when empty (mirrors toJson) so the backend keeps its own defaults.
 */
export function toCreatePayload(
  form: WizardFormState,
): CreateEstablishmentPayload {
  const center = CITY_CENTER[form.city] ?? DEFAULT_CITY_CENTER;
  const attributes = selectedAttributes(form);

  const payload: CreateEstablishmentPayload = {
    name: form.name.trim(),
    categories: form.categories,
    cuisines: form.cuisines,
    city: form.city,
    address: buildAddress(form),
    latitude: form.latitude ?? center.lat,
    longitude: form.longitude ?? center.lng,
    working_hours: buildWorkingHours(form),
  };

  const description = form.description.trim();
  if (description) payload.description = description;
  // A contact that does not pass the form's check is left out — the backend
  // would refuse the whole save for it (contacts.ts, С6).
  const phone = contactValue(form, 'phone');
  if (phone) payload.phone = phone;
  const email = contactValue(form, 'email');
  if (email) payload.email = email;
  const website = contactValue(form, 'website');
  if (website) payload.website = website;
  if (form.priceRange) payload.price_range = form.priceRange;
  if (Object.keys(attributes).length > 0) payload.attributes = attributes;
  if (form.interiorPhotos.length) {
    payload.interior_photos = form.interiorPhotos.map((p) => p.url);
  }
  if (form.menuPhotos.length) {
    payload.menu_photos = form.menuPhotos.map((p) => p.url);
  }
  if (form.menuPdfs.length) payload.menu_pdfs = form.menuPdfs;
  if (form.primaryPhotoUrl) payload.primary_photo = form.primaryPhotoUrl;

  return payload;
}

/** The links of the form's files, bucket by bucket, as a save lists them. */
function fileUrls(form: WizardFormState): { interior: string[]; menu: string[] } {
  return {
    interior: form.interiorPhotos.map((p) => p.url),
    // The menu PDFs too: for the server they are type='menu' files like the
    // photos, and leaving one out of the list would delete it (data loss).
    menu: [...form.menuPhotos, ...form.menuPdfs].map((file) => file.url),
  };
}

/**
 * Build the update payload (desired-state PUT). Image media arrays are ALWAYS
 * included (even empty) so the backend's delete-missing/insert-new sync can
 * remove media the partner deleted. menu_pdfs are excluded — PUT does not process
 * them (asymmetry Q1); post-create PDFs go through POST /:id/media in Commit 4.
 *
 * Seen files (V5, 11.12.2026). The card may gain or lose files in another
 * window or in the app while this form is open, and a list alone says «remove
 * everything else»: the save of a form opened earlier erased a menu file it
 * had never shown, together with the dishes and prices the partner had put
 * right. So beside each list goes `…_seen` — the files this form knows the
 * server to hold: those of `saved`, and a PDF it attached since. The server
 * removes a file only when it is seen and off the list, and does not bring
 * back a seen file that was removed elsewhere. A form that knows nothing of
 * the server (no `saved`) sends empty lists, and so removes nothing: without
 * the fields it would pass for an old client, whose list removes all it lacks.
 *
 * The cover goes only when it is not the one in `saved` — the partner changed
 * it in this form; otherwise a form opened earlier would put its own back.
 *
 * Erasing (сверка находок тестировщика с сайтом, 18.10, пункт С7). For the
 * backend an absent field means «leave as stored», and toCreatePayload leaves
 * empty optionals out — so a phone the partner erased came back after a
 * reload. `saved` is what the server holds (the card as loaded, then each
 * accepted save): an optional field that is empty in the form and filled in
 * `saved` is sent as the backend's «erase» — '' for the description, {} for
 * the amenities, null for the phone, email, website and average check. Only
 * then: a field that was never filled is not sent, as before.
 */
export function toUpdatePayload(
  form: WizardFormState,
  saved?: WizardFormState | null,
): UpdateEstablishmentPayload {
  const create = toCreatePayload(form);
  // PUT does not process menu_pdfs (asymmetry Q1) — drop it. Image arrays are
  // ALWAYS sent (even empty) so the backend's delete-missing sync can remove
  // media the partner deleted.
  delete create.menu_pdfs;
  const files = fileUrls(form);
  const seen = saved ? fileUrls(saved) : { interior: [], menu: [] };
  // The PDFs attached since that save was sent. An earlier one is among its
  // files — or was off its list, and then that save had it deleted.
  const attached = form.attachedPdfUrls.filter((url) => !saved?.attachedPdfUrls.includes(url));
  const payload: UpdateEstablishmentPayload = {
    ...create,
    interior_photos: files.interior,
    interior_photos_seen: seen.interior,
    menu_photos: files.menu,
    menu_photos_seen: [...seen.menu, ...attached],
  };
  if (saved && form.primaryPhotoUrl === saved.primaryPhotoUrl) delete payload.primary_photo;
  // Autosave runs while the partner is still typing: a day just turned on has no
  // times yet. The server would refuse the whole edit of a card that is not a
  // draft, so until every open day has both times the hours stay in the form and
  // the stored ones are left alone; everything else is saved as usual. Leaving the
  // page before that drops the hours edit: the wizard says they are not saved
  // next to the save state.
  if (incompleteDays(form).length > 0) delete payload.working_hours;
  if (saved) {
    const erased = (now: string, before: string) =>
      now.trim() === '' && before.trim() !== '';
    if (erased(form.description, saved.description)) payload.description = '';
    if (erased(form.phone, saved.phone)) payload.phone = null;
    if (erased(form.email, saved.email)) payload.email = null;
    if (erased(form.website, saved.website)) payload.website = null;
    if (erased(form.priceRange, saved.priceRange)) payload.price_range = null;
    if (form.attributes.length === 0 && saved.attributes.length > 0) {
      payload.attributes = {};
    }
  }
  return payload;
}

function isPdfUrl(url: string): boolean {
  return url.toLowerCase().split('?')[0].endsWith('.pdf');
}

function pdfFileName(url: string): string {
  try {
    const base = decodeURIComponent((url.split('?')[0].split('/').pop() ?? ''));
    return base || 'menu.pdf';
  } catch {
    return 'menu.pdf';
  }
}

/**
 * A stored day as the form shows it. A day off stays a day off. Anything else that
 * does not read as hours — no record for the day, empty times, garbage — is an open
 * day with empty times: the partner sees it unfinished and decides, and until then
 * the stored hours are left alone (toUpdatePayload). Read as a day off, a day
 * without a record would be written as one by the autosave that follows simply
 * opening the page, and guests would read «Закрыто» for a day nobody closed.
 */
function dayFromServer(entry: unknown): DayHoursForm {
  const parsed = parseDayHours(entry);
  if (parsed && !parsed.isOpen) return { isOpen: false, open: '', close: '' };
  return { isOpen: true, open: parsed?.open ?? '', close: parsed?.close ?? '' };
}

/**
 * Hydrate the wizard from an existing establishment (edit mode). The detail's
 * menu_photos mixes images and PDFs (both type='menu'); they are separated by a
 * '.pdf' url heuristic — sufficient because PDFs render as icons (no thumbnail
 * needed). The combined `address` is placed in `street` (the form rebuilds
 * address from street+building; building is left empty — a lossy but reversible
 * split). Attributes are filtered to the canon (legacy non-canon keys dropped).
 */
export function fromDetail(d: PartnerEstablishmentDetail): WizardFormState {
  const storedHours = (d.working_hours ?? {}) as Record<string, unknown>;
  const workingHours = {} as Record<DayKey, DayHoursForm>;
  for (const day of DAY_KEYS) {
    workingHours[day] = dayFromServer(storedHours[day]);
  }

  const attrs = d.attributes ?? {};
  const attributes = ATTRIBUTE_KEYS.filter((k) => attrs[k] === true);

  const interiorPhotos: WizardPhoto[] = (d.interior_photos ?? []).map((url) => ({
    url,
  }));
  const menuUrls = d.menu_photos ?? [];
  const menuPhotos: WizardPhoto[] = menuUrls
    .filter((u) => !isPdfUrl(u))
    .map((url) => ({ url }));
  const menuPdfs: WizardPdf[] = menuUrls.filter(isPdfUrl).map((url) => ({
    url,
    thumbnail_url: url,
    preview_url: url,
    file_name: pdfFileName(url),
  }));

  return {
    categories: d.categories ?? [],
    cuisines: d.cuisines ?? [],
    name: d.name ?? '',
    description: d.description ?? '',
    phone: d.phone ?? '',
    email: d.email ?? '',
    website: d.website ?? '',
    priceRange: d.price_range ?? '',
    attributes,
    interiorPhotos,
    menuPhotos,
    menuPdfs,
    attachedPdfUrls: [],
    primaryPhotoUrl: d.primary_photo?.url ?? interiorPhotos[0]?.url ?? null,
    city: d.city ?? '',
    street: d.address ?? '',
    building: '',
    latitude: d.latitude,
    longitude: d.longitude,
    workingHours,
  };
}
