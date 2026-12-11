'use server';

import { revalidatePath } from 'next/cache';

import { SUPPORT_EMAIL } from '@/lib/account/deletion';
import { mayDropCachedPage } from '@/lib/cached-page-drops';
import { isDetailPath } from '@/lib/detail-path';

import { getReviews } from '@/lib/api/endpoints/establishments';
import { currentVisitor } from '@/lib/api/visitor';
import {
  createReview,
  deleteReview,
  updateReview,
} from '@/lib/api/endpoints/reviews';
import { personText } from '@/lib/api/person-text';
import { ApiError, type PublicReview } from '@/lib/api/types';
import { getSessionUser } from '@/lib/auth/session';
import {
  DETAIL_REVIEWS_LIMIT,
  authorOnlyReviews,
} from '@/lib/establishment-helpers';
import { verifyToReviewText } from '@/lib/reviews/email-gate';

/*
 * Review Server Actions (reviews-write Slice 1 create + Slice 2 edit/delete).
 * The state-changing writes are Server Actions for Next 16's built-in POST-only
 * + Origin/Host CSRF defense — same rationale as favorites/actions.ts and
 * auth/actions.ts (no Route Handler, no middleware). Fallback to a buffered
 * Route Handler ONLY if edge-503 recurs on write; favorites' single authed call
 * survived Railway edge, so Server Actions are expected fine here
 * (feedback_railway_edge_503).
 *
 * All three actions share the {ok} union, the 422-ARRAY field mapping, and the
 * LITERAL revalidatePath on success; they differ only in the per-code Russian
 * texts (edit/delete have ownership codes and can never hit 409/429 — the
 * duplicate check and the daily quota are create-only, Discovery §2/§4).
 */

export type ReviewActionResult =
  | { ok: true }
  | {
      ok: false;
      code: string;
      message: string;
      fieldErrors?: Record<string, string>;
    };

export type CreateReviewResult = ReviewActionResult;

/**
 * Per-field Russian texts keyed by the backend validator's field names
 * (content / rating). The backend validator texts are English and never surface
 * in the UI — mirror of auth/actions.ts FIELD_TEXTS_RU for the review fields.
 */
const FIELD_TEXTS_RU: Record<string, string> = {
  // The text is optional (a review of one rating), so the only rule left on
  // the field is its length.
  content: 'Текст отзыва: не больше 1000 символов.',
  rating: 'Поставьте оценку от 1 до 5.',
};

const VALIDATION_SUMMARY_RU = 'Проверьте правильность заполнения полей.';

/**
 * Create a review. On success busts the ISR detail page so the new review is
 * visible on next render; returns a mapped `{ok:false, code, message,
 * fieldErrors?}` on any rejection (the modal renders per-field 422 + a summary
 * banner for 409/429/network). No `content` — a review of one rating: the
 * endpoint then gets no `content` key at all.
 */
export async function createReviewAction(input: {
  establishmentId: string;
  rating: number;
  content?: string;
  detailPath: string;
}): Promise<CreateReviewResult> {
  try {
    await createReview({
      establishmentId: input.establishmentId,
      rating: input.rating,
      ...(input.content !== undefined ? { content: input.content } : {}),
    });
  } catch (err) {
    const daily = dailyLimitRefusal(err);
    if (daily) return daily;
    const unverified = await emailNotVerifiedRefusal(err);
    if (unverified) return unverified;
    return mapReviewError(err, messageForCreateCode);
  }

  // Literal path → invalidates EXACTLY this one detail page. A dynamic pattern
  // (`/[city]/[category]/[slug]`) would need type:'page' and would revalidate
  // ALL establishments (Discovery Q7). The /reviews route is force-dynamic and
  // needs no invalidation.
  await dropDetailPage(input.detailPath);
  return { ok: true };
}

/**
 * Update the user's own review (rating + content — the form always submits
 * both; content '' erases the text, the review keeps only its rating — В5).
 * Mirrors createReviewAction: literal revalidatePath on success only.
 * Ownership is authoritative server-side (403 UNAUTHORIZED_REVIEW_MODIFICATION);
 * the client check on the card is a UX affordance.
 */
export async function updateReviewAction(input: {
  reviewId: string;
  rating: number;
  content: string;
  detailPath: string;
}): Promise<ReviewActionResult> {
  try {
    await updateReview(input.reviewId, {
      rating: input.rating,
      content: input.content,
    });
  } catch (err) {
    return mapReviewError(err, messageForUpdateCode);
  }
  await dropDetailPage(input.detailPath);
  return { ok: true };
}

/**
 * Delete (soft) the user's own review. Terminal for this establishment: the
 * backend still finds the tombstone on a later create → 409 DUPLICATE_REVIEW
 * (R2 — the confirm dialog carries the warning). Success busts the literal
 * detail path so the card disappears and the recomputed aggregate re-renders.
 */
export async function deleteReviewAction(input: {
  reviewId: string;
  detailPath: string;
}): Promise<ReviewActionResult> {
  try {
    await deleteReview(input.reviewId);
  } catch (err) {
    return mapReviewError(err, messageForDeleteCode);
  }
  await dropDetailPage(input.detailPath);
  return { ok: true };
}

export type ReloadReviewsResult =
  | { ok: true; reviews: PublicReview[]; authorOnly: PublicReview[] }
  | { ok: false };

/**
 * Re-fetch the detail page's review slice after the page's own fetch failed
 * (ReviewsLoadFailed calls it from the visitor's browser — the public API URL
 * is server-only, hence an action, not a client fetch). The same slice as the
 * page's: the first reviews with text only (В1 = А), and the author's own
 * reviews of one rating among the latest (`authorOnly`, authorOnlyReviews —
 * if that second ask fails, none). No count is returned — the filtered list
 * counts only reviews with text; the island takes the card's `review_count`
 * from the page.
 *
 * On success it also busts the literal detail path: the ISR page cached the
 * failed render (no reviews in its HTML), and without this it would keep it
 * for up to an hour (revalidate = 3600). The path is only revalidated when it
 * is a detail address of THIS slug — `/{city}/{category}/{slug}` — so the
 * action cannot be pointed at an arbitrary route.
 */
export async function reloadReviewsAction(input: {
  slug: string;
  detailPath: string;
}): Promise<ReloadReviewsResult> {
  let shown;
  let latest;
  try {
    // Any browser may call this action: it counts against its visitor, not
    // the site's own budget (lib/api/visitor.ts).
    const visitor = await currentVisitor();
    [shown, latest] = await Promise.all([
      getReviews(
        input.slug,
        { limit: DETAIL_REVIEWS_LIMIT, with_text: true },
        { visitor },
      ),
      getReviews(input.slug, { limit: DETAIL_REVIEWS_LIMIT }, { visitor }).catch(
        () => null,
      ),
    ]);
  } catch {
    return { ok: false };
  }
  if (isDetailPathOf(input.detailPath, input.slug) && await mayDropCachedPage()) {
    revalidatePath(input.detailPath);
  }
  return {
    ok: true,
    reviews: shown.reviews,
    authorOnly: authorOnlyReviews(shown.reviews, latest?.reviews ?? []),
  };
}

/**
 * Drop the cached card page the browser named after a review was written,
 * edited or deleted — only when it is a card address (never the sitemap or
 * the home page, whatever the browser sends) and within the hour's allowance
 * of drops (lib/cached-page-drops.ts; thread «2Г: общие пределы», 10.11.2026).
 * Past the allowance the page renews by itself within the hour.
 */
async function dropDetailPage(path: string): Promise<void> {
  if (isDetailPath(path) && await mayDropCachedPage()) {
    revalidatePath(path);
  }
}

const PATH_SEGMENT = /^[a-z0-9-]+$/i;

function isDetailPathOf(path: string, slug: string): boolean {
  const parts = path.split('/');
  return (
    parts.length === 4 &&
    parts[0] === '' &&
    parts[3] === slug &&
    parts.slice(1).every((part) => PATH_SEGMENT.test(part))
  );
}

/**
 * The daily review quota (10 per Minsk day). The server answers it with the
 * same code as the request-rate limiter — 429 RATE_LIMIT_EXCEEDED — but, since
 * #99, with its own Russian sentence that names the term («…можно написать
 * завтра») and `details` carrying `reviews_limit` / `retry_after` / `reset_at`
 * (plus a Retry-After header). `reviews_limit` is what tells the quota from the
 * rate limiter (whose details are `limit` / `window` / `retry_after`).
 *
 * The site shows the server's sentence as is, like the app does: before
 * 19.10.2026 the eleventh review of the day read «Слишком часто, попробуйте
 * позже», though «later» means after Minsk midnight. If the sentence is not
 * Russian (an older server), the site's own text with the same term is used.
 * The rate limiter keeps the site's «Слишком часто…».
 */
const DAILY_LIMIT_FALLBACK_RU =
  'Лимит отзывов на сегодня исчерпан. Новый отзыв можно написать завтра.';

function dailyLimitRefusal(err: unknown): ReviewActionResult | null {
  if (
    !(err instanceof ApiError) ||
    err.statusCode !== 429 ||
    typeof err.details !== 'object' ||
    err.details === null ||
    !('reviews_limit' in err.details)
  ) {
    return null;
  }
  return {
    ok: false,
    code: err.errorCode ?? 'HTTP_429',
    message: personText(err.message) ?? DAILY_LIMIT_FALLBACK_RU,
  };
}

/**
 * A new review only with a confirmed address (thread «Отзыв без текста», В9):
 * the server refuses it with 422 EMAIL_NOT_VERIFIED. Its own sentence is
 * written for the older app builds («Профиль» → «Подтвердить email»); the
 * site says its own, with the address the code goes to (the display cookie —
 * the address cannot be changed), and the modal puts «Отправить код» under it
 * (VerifyEmailToReview). Checked before mapReviewError, whose fallback for
 * an unknown code — «Не удалось отправить отзыв. Попробуйте позже.» — would
 * not say what to do.
 */
async function emailNotVerifiedRefusal(
  err: unknown,
): Promise<ReviewActionResult | null> {
  if (!(err instanceof ApiError) || err.errorCode !== 'EMAIL_NOT_VERIFIED') {
    return null;
  }
  const user = await getSessionUser().catch(() => null);
  return {
    ok: false,
    code: 'EMAIL_NOT_VERIFIED',
    message: verifyToReviewText(user?.email),
  };
}

function mapReviewError(
  err: unknown,
  messageFor: (code: string | undefined, status: number, details?: unknown) => string,
): ReviewActionResult {
  if (err instanceof ApiError) {
    if (err.errorCode === 'VALIDATION_ERROR') {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: VALIDATION_SUMMARY_RU,
        fieldErrors: mapValidationDetails(err.details),
      };
    }
    return {
      ok: false,
      code: err.errorCode ?? `HTTP_${err.statusCode}`,
      message: messageFor(err.errorCode, err.statusCode, err.details),
    };
  }
  return {
    ok: false,
    code: 'NETWORK',
    message: 'Сеть недоступна. Попробуйте позже.',
  };
}

/**
 * The backend `validate` middleware (errorHandler.js:198) emits `details` as an
 * ARRAY `[{field, message, value}, …]` (express-validator `.array()`, wired at
 * reviewRoutes.js:60) — NOT a `{field: [messages]}` object. An English
 * validator message is replaced with the Russian per-field text; a Russian one
 * — the мат refusal (backend validators/reviewValidation.js, 17.10.2026) — is
 * shown as is. Verified against the real wire (Phase 3.5).
 */
function mapValidationDetails(
  details: unknown,
): Record<string, string> | undefined {
  if (!Array.isArray(details)) return undefined;
  const fieldErrors: Record<string, string> = {};
  for (const entry of details) {
    const field =
      entry && typeof entry === 'object' && 'field' in entry
        ? String((entry as { field: unknown }).field)
        : undefined;
    if (field && field in FIELD_TEXTS_RU) {
      const own = personText((entry as { message?: unknown }).message);
      fieldErrors[field] = own ?? fieldErrors[field] ?? FIELD_TEXTS_RU[field];
    }
  }
  return Object.keys(fieldErrors).length > 0 ? fieldErrors : undefined;
}

/**
 * The earlier review stands under another account of the same person — deleted
 * since, or on the same mailbox (backend services/reviewService.js,
 * DUPLICATE_REASON_OTHER_ACCOUNT). «Вы уже оставили отзыв» would send the
 * person looking for a review this account does not have. The words are the
 * server's own (REVIEW_REFUSALS.DUPLICATE_REVIEW_OTHER_ACCOUNT), approved by
 * the Coordinator on 11.12.2026; the address is for the one whose mailbox had
 * another holder before.
 */
const REVIEWED_FROM_ANOTHER_ACCOUNT =
  'Вы уже оставляли отзыв этому заведению с другой учётной записи. '
  + `От одного человека принимается один отзыв. Если это ошибка, напишите нам: ${SUPPORT_EMAIL}`;

function isOtherAccount(details: unknown): boolean {
  return typeof details === 'object' && details !== null
    && (details as { reason?: unknown }).reason === 'other_account';
}

function messageForCreateCode(
  code: string | undefined,
  status: number,
  details?: unknown,
): string {
  switch (code) {
    case 'DUPLICATE_REVIEW':
      if (isOtherAccount(details)) return REVIEWED_FROM_ANOTHER_ACCOUNT;
      // One-per-establishment. The CTA normally hides create when the user's
      // review is in the loaded set; this is the graceful fallback when it isn't
      // (own review beyond the top-5 — Discovery). Also reached after a delete:
      // deletion is terminal (R2), the tombstone still trips this 409.
      return 'Вы уже оставили отзыв на это заведение.';
    case 'RATE_LIMIT_EXCEEDED':
      // Backend emits RATE_LIMIT_EXCEEDED (NOT the mobile DAILY_QUOTA_EXCEEDED,
      // which is a latent mobile bug — Discovery).
      return 'Слишком часто, попробуйте позже.';
    case 'ESTABLISHMENT_NOT_FOUND':
      return 'Заведение не найдено.';
    case 'ESTABLISHMENT_NOT_ACTIVE':
      // The card left the catalogue (suspended, on moderation…) while its page
      // was still cached — the backend takes no new review there (19.10.2026).
      return 'Это заведение сейчас не показывается в каталоге — оставить отзыв нельзя.';
    case 'NO_SESSION':
      // The CTA gates on auth, so this should not be reached from the modal.
      return 'Войдите, чтобы оставить отзыв.';
    default:
      if (status === 429) return 'Слишком часто, попробуйте позже.';
      return 'Не удалось отправить отзыв. Попробуйте позже.';
  }
}

// Edit/delete cannot 409 or 429 (duplicate check and daily quota are
// create-only), so their maps carry the ownership/not-found codes instead.
function messageForUpdateCode(code: string | undefined): string {
  switch (code) {
    case 'UNAUTHORIZED_REVIEW_MODIFICATION':
      // Client-side ownership is an affordance; this is the authoritative 403.
      return 'Можно изменять только свой отзыв.';
    case 'REVIEW_NOT_FOUND':
      return 'Отзыв не найден. Обновите страницу.';
    case 'NO_SESSION':
      return 'Войдите, чтобы изменить отзыв.';
    default:
      return 'Не удалось сохранить изменения. Попробуйте позже.';
  }
}

function messageForDeleteCode(code: string | undefined): string {
  switch (code) {
    case 'UNAUTHORIZED_REVIEW_DELETION':
      return 'Можно удалять только свой отзыв.';
    case 'REVIEW_NOT_FOUND':
      // Covers an already-deleted review (stale page) — same backend code.
      return 'Отзыв не найден. Обновите страницу.';
    case 'NO_SESSION':
      return 'Войдите, чтобы удалить отзыв.';
    default:
      return 'Не удалось удалить отзыв. Попробуйте позже.';
  }
}
