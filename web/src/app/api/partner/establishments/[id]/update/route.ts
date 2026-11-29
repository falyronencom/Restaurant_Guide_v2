import { NextResponse } from 'next/server';

import type { UpdateEstablishmentPayload } from '@/lib/api/types';
import { updateEstablishmentAction } from '@/lib/partner/operations';
import { hasSessionCookie, MAX_CARD_FORM_BODY_BYTES, readBodyText } from '@/lib/partner/request-body';
import { assertSameOrigin, searchParamsOf } from '@/lib/partner/same-origin';

/*
 * Partner cabinet — autosave / edit PUT (CAT-C-3.14). Buffered POST Route
 * Handler replacing the updateEstablishmentAction Server Action. The body is
 * forwarded VERBATIM to the backend PUT — do NOT reshape it: the menu_photos /
 * menu-PDF preservation contract lives in toUpdatePayload (client-side), and a
 * transport rewrite must not drop fields the backend media-sync reads.
 *
 * `?prevCity=&prevCategory=` — the form's last accepted city and first
 * category: a save of a published card drops the card's public page, and when
 * the save moved the card to another address, the old one too. The server
 * builds both addresses itself from its maps and the card's slug in the API's
 * answer (lib/partner/card-page.ts); the hint can only name an address of
 * this card.
 *
 * Before the body is read (part Б of «Кабинет партнёра на сайте», finding 4
 * of part 1 — as the menu line's edit does): a request without a session
 * cookie is refused (the API would refuse it anyway), and a body over
 * MAX_CARD_FORM_BODY_BYTES is not read further than that.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const blocked = assertSameOrigin(request);
  if (blocked) return blocked;
  if (!hasSessionCookie(request)) {
    return NextResponse.json({ ok: false, code: 'NO_SESSION' }, { status: 401 });
  }

  const { id } = await ctx.params;

  let payload: UpdateEstablishmentPayload;
  try {
    const text = await readBodyText(request, MAX_CARD_FORM_BODY_BYTES);
    if (text === null) {
      return NextResponse.json({ ok: false, code: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
    }
    payload = JSON.parse(text) as UpdateEstablishmentPayload;
  } catch {
    return NextResponse.json({ ok: false, code: 'BAD_REQUEST' }, { status: 400 });
  }

  const query = searchParamsOf(request);
  const city = query.get('prevCity');
  const category = query.get('prevCategory');
  // `drop=0` — the form sends only what the server holds (its autosave as it
  // opens): the page is not dropped. It can only spare a drop, never add one.
  const drop = query.get('drop') !== '0';

  return NextResponse.json(
    await updateEstablishmentAction(id, payload, city || category ? { city, category } : null, { drop }),
  );
}
