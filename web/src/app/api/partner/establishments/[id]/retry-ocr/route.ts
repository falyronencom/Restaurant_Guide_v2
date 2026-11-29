import { NextResponse } from 'next/server';

import { retryOcrAction } from '@/lib/partner/operations';
import { assertSameOrigin } from '@/lib/partner/same-origin';

/*
 * Partner cabinet — «Перезапустить распознавание» of the «Меню» section
 * (CAT-C-3.14 transport: a buffered POST Route Handler). Only the menu files
 * never recognised are read again (backend partnerMenuItemService.retryOcr,
 * thread Н8); saving the card queues new menu files by itself (backend
 * establishmentService media sync). Answers how many files were queued, or
 * the refusal — which limit, or nothing to recognise (lib/partner/operations
 * retryOcrAction).
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  const blocked = assertSameOrigin(request);
  if (blocked) return blocked;
  const { id } = await ctx.params;
  return NextResponse.json(await retryOcrAction(id));
}
