import { NextResponse } from 'next/server';

import { loadFavorites } from '@/lib/account/operations';
import { MAX_ACCOUNT_BODY_BYTES, readBodyText, refuseWithoutSession } from '@/lib/partner/request-body';
import { assertSameOrigin } from '@/lib/partner/same-origin';

/*
 * Account — favorites list (user-ЛК Slice 1). Buffered POST Route Handler on
 * the cabinet transport pattern (CAT-C-3.14): edge-503-immune, same-origin
 * CSRF guard, {ok,…} JSON envelope. POST, not GET: the call rides authedFetch,
 * which may rotate the single-use refresh cookie (not an idempotent read).
 *
 * The session cookie before the body, the body up to MAX_ACCOUNT_BODY_BYTES
 * and BODY_DEADLINE_MS — lib/partner/request-body.ts.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const blocked = assertSameOrigin(request) ?? refuseWithoutSession(request);
  if (blocked) return blocked;
  let page = 1;
  try {
    const text = await readBodyText(request, MAX_ACCOUNT_BODY_BYTES);
    if (typeof text !== 'string') return text;
    const body = JSON.parse(text) as { page?: unknown };
    if (
      typeof body.page === 'number' &&
      Number.isInteger(body.page) &&
      body.page >= 1
    ) {
      page = body.page;
    }
  } catch {
    // No/malformed body → first page (the parameter is optional).
  }
  return NextResponse.json(await loadFavorites(page));
}
