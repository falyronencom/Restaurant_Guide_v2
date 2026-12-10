import { NextResponse } from 'next/server';

import type { CreateEstablishmentPayload } from '@/lib/api/types';
import { createEstablishmentAction } from '@/lib/partner/operations';
import { MAX_CARD_FORM_BODY_BYTES, readBodyText, refuseWithoutSession } from '@/lib/partner/request-body';
import { assertSameOrigin } from '@/lib/partner/same-origin';

/*
 * Partner cabinet — create draft (CAT-C-3.14). Buffered POST Route Handler
 * replacing the createEstablishmentAction Server Action. The first create
 * upgrades user→partner and rotates the session (refreshSession inside the
 * operation): cookie writes are legal here, exactly as in a Server Action, and
 * the rotated cookies ride out on this response.
 *
 * Before the body is read (part Б of «Кабинет партнёра на сайте», finding 4
 * of part 1 — as the menu line's edit does): a request without a session
 * cookie is refused (the first create too is made signed in — the API would
 * refuse it anyway), and a body over MAX_CARD_FORM_BODY_BYTES is not read
 * further than that, nor longer than BODY_DEADLINE_MS.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const blocked = assertSameOrigin(request) ?? refuseWithoutSession(request);
  if (blocked) return blocked;

  let payload: CreateEstablishmentPayload;
  try {
    const text = await readBodyText(request, MAX_CARD_FORM_BODY_BYTES);
    if (typeof text !== 'string') return text;
    payload = JSON.parse(text) as CreateEstablishmentPayload;
  } catch {
    return NextResponse.json({ ok: false, code: 'BAD_REQUEST' }, { status: 400 });
  }

  return NextResponse.json(await createEstablishmentAction(payload));
}
