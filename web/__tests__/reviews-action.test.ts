/**
 * Review Server Actions (Slice 1 create + Slice 2 edit/delete) — mirrors
 * auth-login-action.test.ts. Boundary: the endpoints (endpoints/reviews) +
 * revalidatePath (next/cache) are mocked. Asserts the forwarded payloads, the
 * LITERAL ISR revalidation on success only (one page, not a dynamic pattern),
 * and the Russian error mapping per action — create: 429 RATE_LIMIT_EXCEEDED
 * (NOT the mobile DAILY_QUOTA_EXCEEDED), 409 DUPLICATE_REVIEW, per-field 422,
 * network; edit/delete: the ownership 403s + 404 (409/429 unreachable there —
 * duplicate check and daily quota are create-only).
 */
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@/lib/api/endpoints/establishments', () => ({
  getReviews: jest.fn(),
}));
jest.mock('@/lib/api/endpoints/reviews', () => ({
  createReview: jest.fn(),
  updateReview: jest.fn(),
  deleteReview: jest.fn(),
}));
// The display cookie's address, for the В9 words on EMAIL_NOT_VERIFIED.
jest.mock('@/lib/auth/session', () => ({ getSessionUser: jest.fn() }));

import { revalidatePath } from 'next/cache';

import { _resetForTests as resetDrops } from '@/lib/cached-page-drops';

import { getReviews } from '@/lib/api/endpoints/establishments';
import {
  createReview,
  deleteReview,
  updateReview,
} from '@/lib/api/endpoints/reviews';
import { ApiError } from '@/lib/api/types';
import { getSessionUser } from '@/lib/auth/session';
import {
  createReviewAction,
  deleteReviewAction,
  reloadReviewsAction,
  updateReviewAction,
} from '@/lib/reviews/actions';

const createReviewMock = createReview as jest.Mock;
const updateReviewMock = updateReview as jest.Mock;
const deleteReviewMock = deleteReview as jest.Mock;
const revalidatePathMock = revalidatePath as jest.Mock;

const INPUT = {
  establishmentId: '11111111-1111-1111-1111-111111111111',
  rating: 5,
  content: 'Отличное место, вернёмся.',
  detailPath: '/minsk/restorany/some-slug',
};

const UPDATE_INPUT = {
  reviewId: '22222222-2222-2222-2222-222222222222',
  rating: 4,
  content: 'Стало ещё лучше.',
  detailPath: '/minsk/restorany/some-slug',
};

const DELETE_INPUT = {
  reviewId: '22222222-2222-2222-2222-222222222222',
  detailPath: '/minsk/restorany/some-slug',
};

beforeEach(() => {
  jest.clearAllMocks();
  // A fresh hour of page drops (lib/cached-page-drops.ts) for every test.
  resetDrops();
});

describe('createReviewAction — success', () => {
  it('forwards the payload, busts the literal detail path, returns {ok:true}', async () => {
    createReviewMock.mockResolvedValue(undefined);

    const result = await createReviewAction(INPUT);

    expect(createReviewMock).toHaveBeenCalledWith({
      establishmentId: INPUT.establishmentId,
      rating: 5,
      content: 'Отличное место, вернёмся.',
    });
    // Literal path → exactly this one page (a dynamic pattern would need
    // type:'page' and hit every establishment — Discovery Q7).
    expect(revalidatePathMock).toHaveBeenCalledWith('/minsk/restorany/some-slug');
    expect(result).toEqual({ ok: true });
  });

  it('a review of one rating (no content) reaches the endpoint with no `content` key', async () => {
    createReviewMock.mockResolvedValue(undefined);

    const result = await createReviewAction({
      establishmentId: INPUT.establishmentId,
      rating: 3,
      detailPath: INPUT.detailPath,
    });

    expect(createReviewMock).toHaveBeenCalledTimes(1);
    const sent = createReviewMock.mock.calls[0][0];
    expect(sent).toStrictEqual({
      establishmentId: INPUT.establishmentId,
      rating: 3,
    });
    expect(sent).not.toHaveProperty('content');
    expect(result).toEqual({ ok: true });
  });
});

describe('createReviewAction — error mapping (never revalidates)', () => {
  it('maps 429 RATE_LIMIT_EXCEEDED to «Слишком часто…» (NOT DAILY_QUOTA)', async () => {
    createReviewMock.mockRejectedValue(
      new ApiError(429, 'Rate limit exceeded', 'RATE_LIMIT_EXCEEDED'),
    );

    const result = await createReviewAction(INPUT);

    expect(result).toMatchObject({ ok: false, code: 'RATE_LIMIT_EXCEEDED' });
    expect((result as { message: string }).message).toMatch(/Слишком часто/);
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it('maps 409 DUPLICATE_REVIEW to the one-per-establishment message', async () => {
    createReviewMock.mockRejectedValue(
      new ApiError(409, 'Duplicate', 'DUPLICATE_REVIEW'),
    );

    const result = await createReviewAction(INPUT);

    expect(result).toMatchObject({ ok: false, code: 'DUPLICATE_REVIEW' });
    expect((result as { message: string }).message).toMatch(
      /уже оставили отзыв/,
    );
  });

  // The earlier review is another account's of the same person (a deleted
  // one, or one on the same mailbox): the approved words, as a literal.
  it('409 DUPLICATE_REVIEW with reason other_account — its own words; another reason — the usual ones', async () => {
    createReviewMock.mockRejectedValueOnce(
      new ApiError(409, 'Duplicate', 'DUPLICATE_REVIEW', { reason: 'other_account' }),
    );
    expect(await createReviewAction(INPUT)).toMatchObject({
      ok: false,
      code: 'DUPLICATE_REVIEW',
      message: 'Вы уже оставляли отзыв этому заведению с другой учётной записи. '
        + 'От одного человека принимается один отзыв. Если это ошибка, напишите нам: support@nirivio.by',
    });

    createReviewMock.mockRejectedValueOnce(
      new ApiError(409, 'Duplicate', 'DUPLICATE_REVIEW', { reason: 'something_else' }),
    );
    expect(await createReviewAction(INPUT)).toMatchObject({
      message: 'Вы уже оставили отзыв на это заведение.',
    });
  });

  it('maps 422 VALIDATION_ERROR details (array wire shape) to per-field Russian texts', async () => {
    // Real wire: the backend `validate` middleware emits `details` as an ARRAY
    // [{field, message, value}] (errorHandler.js:198), NOT a {field:[msgs]}
    // object. Pinning the true shape so the mock cannot re-green the old bug.
    // The text is optional now: an English refusal of the field (the length)
    // gets the site's text; the Russian мат refusal passes as is (below).
    createReviewMock.mockRejectedValue(
      new ApiError(422, 'Validation', 'VALIDATION_ERROR', [
        {
          field: 'content',
          message: 'Review content must not exceed 1000 characters',
          value: '…',
        },
      ]),
    );

    const result = await createReviewAction(INPUT);

    expect(result).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      fieldErrors: { content: 'Текст отзыва: не больше 1000 символов.' },
    });
  });

  it("shows the server's Russian refusal of the text as is (мат)", async () => {
    const text = 'Текст содержит нецензурные выражения — уберите их, пожалуйста';
    createReviewMock.mockRejectedValue(
      new ApiError(422, 'Validation failed', 'VALIDATION_ERROR', [
        { field: 'content', message: text, value: '…' },
      ]),
    );

    const result = await createReviewAction(INPUT);

    expect(result).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      fieldErrors: { content: text },
    });
  });

  it('maps a non-ApiError (transport) to NETWORK', async () => {
    createReviewMock.mockRejectedValue(new Error('boom'));

    const result = await createReviewAction(INPUT);

    expect(result).toMatchObject({ ok: false, code: 'NETWORK' });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });
});

// A new review only with a confirmed address (thread «Отзыв без текста», В9):
// the server's 422 EMAIL_NOT_VERIFIED carries a sentence written for the
// older app builds; the site shows its own, with the address the code goes to.
describe('createReviewAction — an address not confirmed (EMAIL_NOT_VERIFIED)', () => {
  const getSessionUserMock = getSessionUser as jest.Mock;
  const refusal = () =>
    new ApiError(
      422,
      'Чтобы оставить отзыв, подтвердите почту: «Профиль» → «Подтвердить email»',
      'EMAIL_NOT_VERIFIED',
    );

  it('the site\'s own В9 words with the address — not the server\'s text, not «Не удалось…»', async () => {
    getSessionUserMock.mockResolvedValue({
      id: 'u-1',
      email: 'guest@example.com',
      name: 'Гость',
      role: 'user',
      avatarUrl: null,
    });
    createReviewMock.mockRejectedValue(refusal());

    const result = await createReviewAction(INPUT);

    expect(result).toStrictEqual({
      ok: false,
      code: 'EMAIL_NOT_VERIFIED',
      message:
        'Чтобы оставить отзыв, подтвердите почту — пришлём код на guest@example.com',
    });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it('no display cookie: the same words without an address', async () => {
    getSessionUserMock.mockResolvedValue(null);
    createReviewMock.mockRejectedValue(refusal());

    const result = await createReviewAction(INPUT);

    expect(result).toStrictEqual({
      ok: false,
      code: 'EMAIL_NOT_VERIFIED',
      message: 'Чтобы оставить отзыв, подтвердите почту',
    });
  });
});

describe('updateReviewAction — success', () => {
  it('forwards id + both fields, busts the literal detail path, returns {ok:true}', async () => {
    updateReviewMock.mockResolvedValue(undefined);

    const result = await updateReviewAction(UPDATE_INPUT);

    expect(updateReviewMock).toHaveBeenCalledWith(UPDATE_INPUT.reviewId, {
      rating: 4,
      content: 'Стало ещё лучше.',
    });
    expect(revalidatePathMock).toHaveBeenCalledWith(
      '/minsk/restorany/some-slug',
    );
    expect(result).toEqual({ ok: true });
  });

  it('forwards an erased text as content "" — «стереть текст» (В5)', async () => {
    updateReviewMock.mockResolvedValue(undefined);

    await updateReviewAction({ ...UPDATE_INPUT, content: '' });

    expect(updateReviewMock).toHaveBeenCalledWith(UPDATE_INPUT.reviewId, {
      rating: 4,
      content: '',
    });
  });
});

describe('updateReviewAction — error mapping (never revalidates)', () => {
  it('maps the ownership 403 UNAUTHORIZED_REVIEW_MODIFICATION', async () => {
    updateReviewMock.mockRejectedValue(
      new ApiError(403, 'Forbidden', 'UNAUTHORIZED_REVIEW_MODIFICATION'),
    );

    const result = await updateReviewAction(UPDATE_INPUT);

    expect(result).toMatchObject({
      ok: false,
      code: 'UNAUTHORIZED_REVIEW_MODIFICATION',
    });
    expect((result as { message: string }).message).toMatch(
      /только свой отзыв/,
    );
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it('maps 404 REVIEW_NOT_FOUND', async () => {
    updateReviewMock.mockRejectedValue(
      new ApiError(404, 'Not found', 'REVIEW_NOT_FOUND'),
    );

    const result = await updateReviewAction(UPDATE_INPUT);

    expect(result).toMatchObject({ ok: false, code: 'REVIEW_NOT_FOUND' });
    expect((result as { message: string }).message).toMatch(
      /Отзыв не найден/,
    );
  });

  it('maps 422 array details to per-field texts (same shared validate mw as create)', async () => {
    updateReviewMock.mockRejectedValue(
      new ApiError(422, 'Validation', 'VALIDATION_ERROR', [
        { field: 'rating', message: 'Rating must be 1-5', value: 9 },
      ]),
    );

    const result = await updateReviewAction(UPDATE_INPUT);

    expect(result).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      fieldErrors: { rating: expect.stringMatching(/от 1 до 5/) },
    });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it("an edit refused for мат shows the server's text", async () => {
    const text = 'Текст содержит нецензурные выражения — уберите их, пожалуйста';
    updateReviewMock.mockRejectedValue(
      new ApiError(422, 'Validation failed', 'VALIDATION_ERROR', [
        { field: 'content', message: text, value: '…' },
      ]),
    );

    const result = await updateReviewAction(UPDATE_INPUT);

    expect(result).toMatchObject({ ok: false, fieldErrors: { content: text } });
  });

  it('maps a non-ApiError (transport) to NETWORK', async () => {
    updateReviewMock.mockRejectedValue(new Error('boom'));

    const result = await updateReviewAction(UPDATE_INPUT);

    expect(result).toMatchObject({ ok: false, code: 'NETWORK' });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });
});

describe('deleteReviewAction — success', () => {
  it('forwards the id, busts the literal detail path, returns {ok:true}', async () => {
    deleteReviewMock.mockResolvedValue(undefined);

    const result = await deleteReviewAction(DELETE_INPUT);

    expect(deleteReviewMock).toHaveBeenCalledWith(DELETE_INPUT.reviewId);
    expect(revalidatePathMock).toHaveBeenCalledWith(
      '/minsk/restorany/some-slug',
    );
    expect(result).toEqual({ ok: true });
  });
});

describe('deleteReviewAction — error mapping (never revalidates)', () => {
  it('maps the ownership 403 UNAUTHORIZED_REVIEW_DELETION', async () => {
    deleteReviewMock.mockRejectedValue(
      new ApiError(403, 'Forbidden', 'UNAUTHORIZED_REVIEW_DELETION'),
    );

    const result = await deleteReviewAction(DELETE_INPUT);

    expect(result).toMatchObject({
      ok: false,
      code: 'UNAUTHORIZED_REVIEW_DELETION',
    });
    expect((result as { message: string }).message).toMatch(
      /только свой отзыв/,
    );
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it('maps 404 REVIEW_NOT_FOUND (also the already-deleted case)', async () => {
    deleteReviewMock.mockRejectedValue(
      new ApiError(404, 'Not found', 'REVIEW_NOT_FOUND'),
    );

    const result = await deleteReviewAction(DELETE_INPUT);

    expect(result).toMatchObject({ ok: false, code: 'REVIEW_NOT_FOUND' });
    expect((result as { message: string }).message).toMatch(
      /Отзыв не найден/,
    );
  });

  it('maps a non-ApiError (transport) to NETWORK', async () => {
    deleteReviewMock.mockRejectedValue(new Error('boom'));

    const result = await deleteReviewAction(DELETE_INPUT);

    expect(result).toMatchObject({ ok: false, code: 'NETWORK' });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });
});

// Сверка находок тестировщика с сайтом, 18.10 (Х5 / Х23): ReviewsLoadFailed
// re-fetches the detail page's slice after the page's own fetch failed, and a
// success drops the cached failed page.
describe('reloadReviewsAction', () => {
  const getReviewsMock = getReviews as jest.Mock;
  const PAGE = {
    reviews: [{ id: 'r1' }],
    pagination: { page: 1, limit: 5, total: 12, totalPages: 3, hasNext: true, hasPrevious: false },
  };

  // The page's own slice: the first reviews with text (В1 = А), and — from
  // the latest without the filter — the author's own reviews of one rating
  // (Trunk's decision 22.11.2026).
  const WITH_TEXT = { id: 't1', author: { id: 'u-1' }, content: 'Вкусно' };
  const OWN_RATING = { id: 'r9', author: { id: 'u-9' }, content: null };
  const pageOf = (reviews: unknown[]) => ({ ...PAGE, reviews });

  it('returns the first five with text, the author-only ones, and busts the literal detail path', async () => {
    getReviewsMock.mockImplementation(
      async (_slug: string, params: { with_text?: boolean }) =>
        params.with_text ? pageOf([WITH_TEXT]) : pageOf([OWN_RATING, WITH_TEXT]),
    );

    const result = await reloadReviewsAction({
      slug: 'some-slug',
      detailPath: '/minsk/restorany/some-slug',
    });

    expect(getReviewsMock).toHaveBeenCalledTimes(2);
    expect(getReviewsMock).toHaveBeenCalledWith(
      'some-slug',
      { limit: 5, with_text: true },
      { visitor: null },
    );
    expect(getReviewsMock).toHaveBeenCalledWith(
      'some-slug',
      { limit: 5 },
      { visitor: null },
    );
    // No count: the filtered list's total counts only reviews with text —
    // the island shows the card's review_count instead.
    expect(result).toStrictEqual({
      ok: true,
      reviews: [WITH_TEXT],
      authorOnly: [OWN_RATING],
    });
    expect(revalidatePathMock).toHaveBeenCalledWith('/minsk/restorany/some-slug');
  });

  it('the unfiltered ask failing still loads the card: no author-only reviews', async () => {
    getReviewsMock.mockImplementation(
      async (_slug: string, params: { with_text?: boolean }) => {
        if (!params.with_text) throw new ApiError(503, 'down');
        return pageOf([WITH_TEXT]);
      },
    );

    const result = await reloadReviewsAction({
      slug: 'some-slug',
      detailPath: '/minsk/restorany/some-slug',
    });

    expect(result).toStrictEqual({ ok: true, reviews: [WITH_TEXT], authorOnly: [] });
  });

  it('a failure → {ok:false}, nothing revalidated', async () => {
    getReviewsMock.mockRejectedValue(new ApiError(503, 'down'));

    const result = await reloadReviewsAction({
      slug: 'some-slug',
      detailPath: '/minsk/restorany/some-slug',
    });

    expect(result).toEqual({ ok: false });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it.each([
    ['another card', '/minsk/restorany/other-slug'],
    ['a non-detail route', '/profile'],
    ['a deeper path', '/minsk/restorany/some-slug/reviews'],
    ['a path with traversal', '/minsk/../some-slug'],
  ])('never revalidates %s', async (_label, detailPath) => {
    getReviewsMock.mockResolvedValue(PAGE);

    const result = await reloadReviewsAction({ slug: 'some-slug', detailPath });

    expect(result.ok).toBe(true);
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });
});
