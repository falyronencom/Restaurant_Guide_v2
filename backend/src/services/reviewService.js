/**
 * Review Service
 * 
 * This service implements all business logic for the reviews system.
 * It orchestrates database operations through the model layer, enforces
 * business rules, manages transactions, and handles aggregate statistics.
 * 
 * Architecture note: Services contain the "what" and "why" of application
 * behavior. They understand domain concepts and business rules but are
 * independent of HTTP concerns. Controllers call services, services call models.
 */

import * as ReviewModel from '../models/reviewModel.js';
import { publicAuthorId } from '../projections/reviewProjections.js';
import * as NotificationService from './notificationService.js';
import { reviewedFromAnotherAccount } from './reviewAuthorMarks.js';
import { AppError } from '../middleware/errorHandler.js';
import logger from '../utils/logger.js';
import { ACCOUNT_INACTIVE_TEXT, SUPPORT_EMAIL } from '../constants/authRefusals.js';
import { holdActiveAccount } from '../models/activeAccountSql.js';
import { incrementWithExpiry, decrement, getCounter } from '../config/redis.js';
import { secondsUntilMinskMidnight } from '../utils/minskDay.js';

// Rate limiting configuration for review creation
// Directive specifies 10 reviews per day per user as reasonable limit. The day
// is Minsk's calendar day: the counter is born with the first reservation and
// expires at Minsk midnight (decision of the Coordinator 11.10.2026, closing
// 23.09 #26) — secondsUntilMinskMidnight, never a fixed 24 hours.
const RATE_LIMIT_MAX_REVIEWS = 10;

/**
 * What the author reads on the eleventh review of a Minsk day. Russian, and
 * it names the term: the app and the site show the server's Russian text as
 * it is (the site tells this quota from the request-rate limiter by
 * `details.reviews_limit` — web/src/lib/reviews/actions.ts, #105), and
 * before 19.10.2026 the English sentence never reached the screen —
 * the app said «Слишком много запросов. Попробуйте позже», though «later»
 * means after Minsk midnight (test-honesty audit, D3). The envelope — 429
 * RATE_LIMIT_EXCEEDED — is unchanged; `details` and Retry-After say when the
 * quota renews, as the daily upload allowance does (uploadAllowance.js).
 */
export const DAILY_REVIEW_LIMIT_TEXT =
  `Лимит отзывов на сегодня исчерпан: не больше ${RATE_LIMIT_MAX_REVIEWS} в день. `
  + 'Новый отзыв можно написать завтра.';

/**
 * What the author or the partner reads when a review or a response cannot be
 * found, changed or deleted. Russian: the app shows the server's text as it
 * is, and an English one never reached the screen — the app put a general
 * phrase in its place (tester walkthrough 17.10, P10 report, finding 2).
 * The envelope (status and code) is unchanged.
 */
export const REVIEW_REFUSALS = Object.freeze({
  REVIEW_NOT_FOUND: 'Отзыв не найден — возможно, его уже удалили',
  NOT_OWN_REVIEW_MODIFICATION: 'Изменить можно только свой отзыв',
  NOT_OWN_REVIEW_DELETION: 'Удалить можно только свой отзыв',
  NOT_OWN_ESTABLISHMENT_RESPONSE: 'Отвечать можно только на отзывы о своих заведениях',
  NOT_OWN_ESTABLISHMENT_RESPONSE_DELETION: 'Удалить ответ можно только у отзыва о своём заведении',
  RESPONSE_NOT_FOUND: 'У этого отзыва нет ответа — возможно, его уже удалили',
  // Повторный отзыв о том же заведении (409 DUPLICATE_REVIEW). Проверка
  // (ReviewModel.findExistingReview) ищет ЛЮБОЙ прежний отзыв человека об
  // этом заведении — и видимый, и скрытый модератором, и удалённый: новый
  // нельзя написать ни в одном из этих случаев. Изменить можно только
  // видимый — скрытого и удалённого в «Моих отзывах» нет.
  DUPLICATE_REVIEW: 'Вы уже оставляли отзыв об этом заведении — от одного человека принимается один отзыв. '
    + 'Свой отзыв можно изменить в разделе «Мои отзывы». '
    + 'Если прежний отзыв скрыт модератором или удалён, новый написать нельзя.',
  // Тот же код 409 DUPLICATE_REVIEW, но прежний отзыв — с другой учётной
  // записи: удалённой или заведённой на тот же ящик (reviewAuthorMarks.js).
  // «Мои отзывы» здесь не помогут — прежнего отзыва там нет; поддержка — для
  // того, кому ящик достался от прежнего хозяина.
  DUPLICATE_REVIEW_OTHER_ACCOUNT: 'Вы уже оставляли отзыв этому заведению с другой учётной записи. '
    + `От одного человека принимается один отзыв. Если это ошибка, напишите нам: ${SUPPORT_EMAIL}`,
});

/**
 * `details.reason` of the 409 DUPLICATE_REVIEW whose earlier review is another
 * account's: the clients show their own words for the code, and by this they
 * tell the case where «Мои отзывы» would mislead.
 */
export const DUPLICATE_REASON_OTHER_ACCOUNT = 'other_account';

/**
 * What the guest reads when the card is not in the catalogue — on moderation,
 * suspended, rejected, a draft or archived. A new review is taken only on a
 * card the catalogue shows (decision of the Coordinator 19.10.2026, test-honesty
 * audit, question В1); reviews already left stay. Code and status are those of
 * the booking refusal for the same case (bookingService, ESTABLISHMENT_NOT_ACTIVE).
 */
export const ESTABLISHMENT_NOT_ACTIVE_TEXT =
  'Это заведение сейчас не показывается в каталоге — оставить отзыв нельзя';

/**
 * What the guest reads when a new review comes from an e-mail never
 * confirmed: a new review is taken only from a confirmed e-mail (decision of
 * the Coordinator 20.11.2026, thread «Отзыв без текста», instead of В4 — the
 * risk is not padded «fives» but «ones» from rivals and spam; switched on at
 * once, 22.11.2026). The text names the way in the builds people have: the
 * app shows the server's Russian text on a 422 (since 17.10.2026; an older
 * build shows its general «Проверьте правильность заполнения формы»), and
 * «Профиль» → «Подтвердить email» is there since 28.04.2026. The site and the
 * new app lead to the code themselves before the form — with their changes of
 * this thread, which go out before this rule (the site before them answers
 * this code «Попробуйте позже»). A login through Yandex, or through Google
 * whose address Google confirmed, confirms the e-mail, and those people never
 * read the text; a Google account with an unconfirmed address confirms by
 * code as anyone does, or by its next login once Google has confirmed the
 * address. 422, as the other refusals of a review's content — not 403: a 403
 * gets a general phrase in those builds instead of this text.
 */
export const EMAIL_NOT_VERIFIED_TEXT =
  'Чтобы оставить отзыв, подтвердите почту: «Профиль» → «Подтвердить email»';

/**
 * The one rule for a review's text on its way to the database, for a new
 * review and for an edit alike: no text — absent, null, empty or nothing but
 * spaces — is NULL in both text columns, never ''; a text is stored trimmed.
 * A review may be a rating alone (decision of the Coordinator 20.11.2026,
 * thread «Отзыв без текста»), and «has a text» must mean one thing for the
 * lists that keep only reviews with a text (ReviewModel REVIEW_HAS_TEXT_SQL)
 * and for whoever counts them. Over HTTP nothing but a string, null or no
 * value gets here: the validator refuses the rest (validators/reviewValidation.js,
 * optionalReviewText); another value from a direct caller is passed on as it
 * came.
 *
 * @param {*} content - the text as the request brought it
 * @returns {string|null|*} the text to store
 */
export const storedReviewText = (content) => {
  if (typeof content !== 'string') return content ?? null;
  const text = content.trim();
  return text === '' ? null : text;
};

/**
 * Create a new review for an establishment
 * 
 * This is the core business operation that implements the complete review creation
 * workflow with all necessary validations and aggregate updates.
 * 
 * Business rules enforced:
 * - User must exist and be active
 * - The user's e-mail is confirmed (a new review only; editing and deleting
 *   one's own review and the owner's reply are not checked)
 * - Establishment must exist and be shown in the catalogue (status 'active')
 * - User can only have one active review per establishment (enforced by unique constraint),
 *   counting those left from another account of the same person (reviewAuthorMarks.js)
 * - User cannot exceed rate limit of 10 reviews per day
 * - Review content is optional; its length is checked by the validator, and
 *   no text is stored as NULL (storedReviewText)
 * - Aggregate statistics must be updated synchronously
 *
 * @param {Object} reviewData - The review data
 * @param {string} reviewData.user_id - UUID of authenticated user creating the review
 * @param {string} reviewData.establishment_id - UUID of establishment being reviewed
 * @param {number} reviewData.rating - Rating from 1 to 5
 * @param {string|null} [reviewData.content] - Review text; absent, null or
 *   empty — a review of a rating alone
 * @returns {Promise<Object>} Created review with author information
 * @throws {AppError} If validation fails or rate limit exceeded
 */
export const createReview = async (reviewData) => {
  const { user_id, establishment_id, rating } = reviewData;
  const content = storedReviewText(reviewData.content);

  // Step 1: Verify user exists and is active
  const user = await ReviewModel.getUserById(user_id);
  if (!user) {
    throw new AppError('User not found', 404, 'USER_NOT_FOUND');
  }
  if (!user.is_active) {
    throw new AppError(ACCOUNT_INACTIVE_TEXT, 403, 'USER_INACTIVE');
  }

  // Step 1b: a new review only from a confirmed e-mail (EMAIL_NOT_VERIFIED_TEXT).
  // Before the card and the daily quota are looked at: the refusal costs the
  // guest nothing and tells nothing about the card.
  if (user.email_verified !== true) {
    throw new AppError(EMAIL_NOT_VERIFIED_TEXT, 422, 'EMAIL_NOT_VERIFIED');
  }

  // Step 2: The establishment exists and the catalogue shows it — status
  // 'active', the predicate of the public catalogue (publicService,
  // searchService), not a list of the statuses to refuse. Checked before the
  // quota slot is reserved, so a refused attempt costs the author nothing. A
  // card suspended between this read and the insert gets a review left a
  // moment before its suspension — the same as one left earlier, which stays.
  const establishmentStatus = await ReviewModel.getEstablishmentStatus(establishment_id);
  if (establishmentStatus === null) {
    throw new AppError('Establishment not found', 404, 'ESTABLISHMENT_NOT_FOUND');
  }
  if (establishmentStatus !== 'active') {
    throw new AppError(ESTABLISHMENT_NOT_ACTIVE_TEXT, 400, 'ESTABLISHMENT_NOT_ACTIVE');
  }

  // Step 3: Reserve a slot of the daily quota (10 reviews per day per user).
  // Reserve first, check after: INCR is atomic, so simultaneous requests
  // cannot all read «9» and all pass — the eleventh reservation sees 11 and is
  // refused (critics' pack 1, point 5 — Codex B7). A slot reserved by an
  // attempt that does not end in a review is given back (decrement). Without
  // Redis the counter answers 1 and the quota is skipped — decision 23.09 #22.
  const rateLimitKey = `reviews:ratelimit:${user_id}`;
  const now = new Date();
  const secondsLeft = secondsUntilMinskMidnight(now);
  const reserved = await incrementWithExpiry(rateLimitKey, secondsLeft);

  if (reserved > RATE_LIMIT_MAX_REVIEWS) {
    await decrement(rateLimitKey);
    logger.warn('Rate limit exceeded for review creation', {
      userId: user_id,
      currentCount: reserved - 1,
      limit: RATE_LIMIT_MAX_REVIEWS,
    });
    throw Object.assign(
      new AppError(DAILY_REVIEW_LIMIT_TEXT, 429, 'RATE_LIMIT_EXCEEDED', {
        reviews_limit: RATE_LIMIT_MAX_REVIEWS,
        retry_after: secondsLeft,
        // Minsk midnight: whole seconds from the current second
        reset_at: new Date((Math.floor(now.getTime() / 1000) + secondsLeft) * 1000).toISOString(),
      }),
      { retryAfter: secondsLeft },
    );
  }

  // Step 4: Check for existing review (duplicate detection)
  // The unique constraint will also catch this, but we check explicitly to provide better error message
  const existingReview = await ReviewModel.findExistingReview(user_id, establishment_id);
  if (existingReview) {
    await decrement(rateLimitKey);
    throw new AppError(REVIEW_REFUSALS.DUPLICATE_REVIEW, 409, 'DUPLICATE_REVIEW');
  }
  if (await reviewedFromAnotherAccount(user_id, establishment_id)) {
    await decrement(rateLimitKey);
    throw new AppError(
      REVIEW_REFUSALS.DUPLICATE_REVIEW_OTHER_ACCOUNT,
      409,
      'DUPLICATE_REVIEW',
      { reason: DUPLICATE_REASON_OTHER_ACCOUNT },
    );
  }

  // Step 5: Create review and update aggregates in ONE transaction: either
  // both land or neither (Codex B6). The schema trigger writes a rating that
  // counts hidden reviews in; the service's recalculation is the one that
  // excludes them, and it must not be lost between the insert and the answer.
  // Once the transaction has committed, the slot is spent whatever happens to
  // the response: a failing SELECT after the commit must not give it back
  // (review of 09.10.2026).
  let committed = false;
  try {
    const createdReview = await ReviewModel.executeInTransaction(async (client) => {
      // The account again, inside the transaction and under a share lock: a
      // block from the panel (adminUserService.blockUser) holds the row FOR
      // UPDATE while it hides the person's reviews. Without this a request
      // that passed the checks above before the block committed inserted its
      // review after it — visible, and outside the block's list (Phase 3.5
      // review). Now it waits for the block and is refused; or the block waits
      // for it and hides the review with the others.
      const account = await client.query(
        'SELECT is_active FROM users WHERE id = $1 FOR SHARE',
        [user_id],
      );
      if (account.rows[0]?.is_active !== true) {
        throw new AppError(ACCOUNT_INACTIVE_TEXT, 403, 'USER_INACTIVE');
      }
      const created = await ReviewModel.createReview({
        user_id,
        establishment_id,
        rating,
        content,
      }, client);
      await ReviewModel.updateEstablishmentAggregates(establishment_id, client);
      return created;
    });
    committed = true;

    // Fetch complete review with author information for response
    const reviewWithAuthor = await ReviewModel.findReviewById(createdReview.id);

    // Notify establishment partner: the feed entry before the answer, the push
    // in the background inside the notifier. The review is already committed;
    // the notifier logs its own failure, so this cannot fail the request.
    await NotificationService.notifyNewReview(createdReview.id, establishment_id)
      .catch(() => {});

    logger.info('Review created successfully', {
      reviewId: createdReview.id,
      userId: user_id,
      establishmentId: establishment_id,
      rating,
    });

    return reviewWithAuthor;
  } catch (error) {
    // No review came out of this attempt — the reserved slot goes back.
    if (!committed) {
      await decrement(rateLimitKey);
    }

    // A refusal of the service itself (the account switched off meanwhile).
    if (error instanceof AppError) throw error;

    // Handle specific database errors with better messages
    if (error.code === '23505') {
      // Unique constraint violation - duplicate review
      throw new AppError(REVIEW_REFUSALS.DUPLICATE_REVIEW, 409, 'DUPLICATE_REVIEW');
    }
    if (error.code === '23503') {
      // Foreign key violation
      throw new AppError(
        'Invalid user or establishment reference',
        400,
        'INVALID_REFERENCE',
      );
    }
    if (error.code === '23514') {
      // Check constraint violation (rating out of range or content length)
      throw new AppError(
        'Review data violates database constraints',
        400,
        'CONSTRAINT_VIOLATION',
      );
    }

    // Log unexpected errors
    logger.error('Unexpected error creating review', {
      error: error.message,
      stack: error.stack,
      userId: user_id,
      establishmentId: establishment_id,
    });

    // Re-throw as generic error
    throw new AppError(
      'Failed to create review',
      500,
      'REVIEW_CREATION_FAILED',
    );
  }
};

/**
 * Get a specific review by ID
 *
 * @param {string} reviewId - UUID of the review to retrieve
 * @returns {Promise<Object>} Review object with author and establishment information
 * @throws {AppError} If review not found, moderator-hidden, or soft-deleted
 */
export const getReviewById = async (reviewId) => {
  const review = await ReviewModel.findReviewById(reviewId);

  // Single-fetch parity with the list path (OSB-I2): a moderator-hidden or
  // soft-deleted review must not stay readable by direct UUID. This function
  // backs ONLY the public GET /reviews/:id — owner/partner mutation flows
  // read the model directly and keep their access to hidden rows.
  if (!review || review.is_deleted || !review.is_visible) {
    throw new AppError(REVIEW_REFUSALS.REVIEW_NOT_FOUND, 404, 'REVIEW_NOT_FOUND');
  }

  return review;
};

/**
 * Get all reviews for a specific establishment with pagination
 * 
 * @param {string} establishmentId - UUID of the establishment
 * @param {Object} options - Query options
 * @param {number} options.page - Page number (1-indexed)
 * @param {number} options.limit - Results per page
 * @param {string} options.sort - Sort order: 'newest', 'highest', 'lowest'
 * @param {boolean} [options.withText=false] - only the reviews that have a
 *   text (the card's first reviews, decision В1 = А); `pagination.total` then
 *   counts the same reviews. The number of all reviews is the card's
 *   review_count.
 * @returns {Promise<Object>} Object with reviews array and pagination metadata
 * @throws {AppError} If establishment not found
 */
export const getEstablishmentReviews = async (establishmentId, options = {}) => {
  const {
    page = 1,
    limit = 10,
    sort = 'newest',
    dateFrom,
    dateTo,
    withText = false,
  } = options;

  // Verify establishment exists
  const establishmentExists = await ReviewModel.establishmentExists(establishmentId);
  if (!establishmentExists) {
    throw new AppError('Establishment not found', 404, 'ESTABLISHMENT_NOT_FOUND');
  }

  // Calculate offset for pagination
  const offset = (page - 1) * limit;

  // Validate sort parameter
  const validSortOrders = ['newest', 'highest', 'lowest'];
  const sortBy = validSortOrders.includes(sort) ? sort : 'newest';

  // Fetch reviews and total count: one set of filters for both — the date
  // range and «with a text only» — so the total counts what the pages show
  const filters = { dateFrom, dateTo, withText: withText === true };
  const [reviews, totalCount] = await Promise.all([
    ReviewModel.findReviewsByEstablishment(establishmentId, {
      limit,
      offset,
      sortBy,
      ...filters,
    }),
    ReviewModel.countReviewsByEstablishment(establishmentId, filters),
  ]);

  // Calculate pagination metadata
  const totalPages = Math.ceil(totalCount / limit);
  const hasNext = page < totalPages;
  const hasPrevious = page > 1;

  // Format author information in response
  const formattedReviews = reviews.map((review) => ({
    id: review.id,
    establishment_id: review.establishment_id,
    rating: review.rating,
    content: review.content,
    partner_response: review.partner_response,
    partner_response_at: review.partner_response_at,
    partner_responder_id: review.partner_responder_id,
    is_edited: review.is_edited,
    created_at: review.created_at,
    updated_at: review.updated_at,
    author: {
      id: publicAuthorId(review),
      name: review.author_name,
      avatar_url: review.author_avatar,
    },
  }));

  return {
    reviews: formattedReviews,
    pagination: {
      page,
      limit,
      total: totalCount,
      pages: totalPages,
      hasNext,
      hasPrevious,
    },
  };
};

/**
 * Get all reviews written by a specific user with pagination
 * 
 * @param {string} userId - UUID of the user
 * @param {Object} options - Query options
 * @param {number} options.page - Page number (1-indexed)
 * @param {number} options.limit - Results per page
 * @returns {Promise<Object>} Object with reviews array and pagination metadata
 * @throws {AppError} If user not found
 */
export const getUserReviews = async (userId, options = {}) => {
  const {
    page = 1,
    limit = 10,
  } = options;

  // Verify user exists. A switched-off account — deleted or blocked — has no
  // public list: by its id it would gather every review of a deleted person
  // under one address (reviewProjections.publicAuthorId).
  const user = await ReviewModel.getUserById(userId);
  if (!user || user.is_active === false) {
    throw new AppError('User not found', 404, 'USER_NOT_FOUND');
  }

  // Calculate offset for pagination
  const offset = (page - 1) * limit;

  // Fetch reviews and total count
  const [reviews, totalCount] = await Promise.all([
    ReviewModel.findReviewsByUser(userId, { limit, offset }),
    ReviewModel.countReviewsByUser(userId),
  ]);

  // Calculate pagination metadata
  const totalPages = Math.ceil(totalCount / limit);
  const hasNext = page < totalPages;
  const hasPrevious = page > 1;

  // Format establishment information in response
  const formattedReviews = reviews.map((review) => ({
    id: review.id,
    establishment_id: review.establishment_id,
    rating: review.rating,
    content: review.content,
    partner_response: review.partner_response,
    partner_response_at: review.partner_response_at,
    partner_responder_id: review.partner_responder_id,
    is_edited: review.is_edited,
    created_at: review.created_at,
    updated_at: review.updated_at,
    establishment: {
      id: review.establishment_id,
      name: review.establishment_name,
      city: review.establishment_city,
      // The model hands the place's categories as an array
      // (establishment_categories); the app shows one line of type — a
      // string, the first category. Read under another name, the field never
      // came at all and «Мои отзывы» showed no type (test-honesty audit, D8).
      category: Array.isArray(review.establishment_categories)
        && review.establishment_categories.length > 0
        ? review.establishment_categories[0]
        : null,
      // Under the type the app shows one line of cuisine — a string, the
      // first cuisine of the place, as with the category. The app read it
      // and the place's photo under names this answer never had, so «Мои
      // отзывы» showed no cuisine and a grey circle instead of the photo
      // (D4, finding 1, 25.10.2026).
      cuisine: Array.isArray(review.establishment_cuisines)
        && review.establishment_cuisines.length > 0
        ? review.establishment_cuisines[0]
        : null,
      // The place's cover — the same link the catalog lists give, and only
      // while the catalog shows the place: the model drops it for a card that
      // is not active (suspended, archived, on moderation). This list is
      // public, and a suspended card's partner can still change its photos.
      primary_image_url: review.establishment_primary_image_url || null,
    },
  }));

  return {
    reviews: formattedReviews,
    pagination: {
      page,
      limit,
      total: totalCount,
      pages: totalPages,
      hasNext,
      hasPrevious,
    },
  };
};

/**
 * Update an existing review
 * 
 * This operation allows the review author to modify rating and/or content.
 * The updated_at timestamp is automatically updated and is_edited flag is set.
 * Establishment aggregate statistics are recalculated after every update
 * (the rating trigger fires on any update and counts hidden reviews).
 * 
 * Authorization note: The controller must verify that the authenticated user
 * is the review author before calling this service method. This service focuses
 * on business logic, not authorization.
 * 
 * @param {string} reviewId - UUID of the review to update
 * @param {string} userId - UUID of authenticated user (for authorization check)
 * @param {Object} updates - Fields to update
 * @param {number} [updates.rating] - New rating (optional)
 * @param {string|null} [updates.content] - New content (optional); '' or
 *   null erase the text — the review becomes a rating alone
 * @returns {Promise<Object>} Updated review object
 * @throws {AppError} If review not found, user unauthorized, or no fields provided
 */
export const updateReview = async (reviewId, userId, updates) => {
  // Verify at least one field is being updated. A field is there when its key
  // is: content '' or null erases the text, it is not «nothing sent» — the
  // falsy test answered such an edit 400 NO_UPDATE_FIELDS.
  if (updates.rating === undefined && updates.content === undefined) {
    throw new AppError(
      'At least one field (rating or content) must be provided for update',
      400,
      'NO_UPDATE_FIELDS',
    );
  }
  const changes = updates.content === undefined
    ? updates
    : { ...updates, content: storedReviewText(updates.content) };

  // Fetch current review to verify existence and authorization
  const currentReview = await ReviewModel.findReviewById(reviewId);
  if (!currentReview) {
    throw new AppError(REVIEW_REFUSALS.REVIEW_NOT_FOUND, 404, 'REVIEW_NOT_FOUND');
  }

  // Verify user is the review author (authorization check)
  if (currentReview.user_id !== userId) {
    throw new AppError(
      REVIEW_REFUSALS.NOT_OWN_REVIEW_MODIFICATION,
      403,
      'UNAUTHORIZED_REVIEW_MODIFICATION',
    );
  }

  // Determine if rating is changing (affects whether we need to update aggregates)
  const ratingChanged = updates.rating !== undefined && updates.rating !== currentReview.rating;

  try {
    const updatedReview = await ReviewModel.executeInTransaction(async (client) => {
      // The author's account first, under a share lock, as createReview does
      // (activeAccountSql.js). The deletion of the account holds the row FOR
      // UPDATE and erases the text of the author's hidden and deleted
      // reviews: an edit that waited for it is refused, instead of writing
      // a text under «Гость» — into a hidden review, the text the deletion
      // has just erased (critic 2Г, items 2.02 and 2.03). A block from the
      // panel is waited for the same way.
      if (!await holdActiveAccount(client, userId)) {
        throw new AppError(ACCOUNT_INACTIVE_TEXT, 403, 'USER_INACTIVE');
      }

      // Update the review. A deleted one is not updated — deleted before the
      // read above (by its author elsewhere, or by a moderator) or between the
      // read and this write — and answers as deleting it again does: 404.
      // Until 2026-11-02 it was 500 «Сбой на сервере» (minor defects П4).
      const updated = await ReviewModel.updateReview(reviewId, changes, client);
      if (!updated) {
        throw new AppError(REVIEW_REFUSALS.REVIEW_NOT_FOUND, 404, 'REVIEW_NOT_FOUND');
      }

      // Recount on every update, not only when the rating changed: the UPDATE
      // fired the rating trigger, which counts hidden reviews too, and a
      // text-only edit would otherwise leave a hidden review in the rating.
      // In the same transaction: the text and the rating land together.
      await ReviewModel.updateEstablishmentAggregates(currentReview.establishment_id, client);
      return updated;
    });
    if (ratingChanged) {
      logger.info('Establishment aggregates updated after review rating change', {
        reviewId,
        oldRating: currentReview.rating,
        newRating: updates.rating,
        establishmentId: currentReview.establishment_id,
      });
    }

    // Fetch complete review with author information for response
    const reviewWithAuthor = await ReviewModel.findReviewById(updatedReview.id);

    logger.info('Review updated successfully', {
      reviewId,
      userId,
      updatedFields: Object.keys(updates),
      ratingChanged,
    });

    return reviewWithAuthor;
  } catch (error) {
    // Re-throw if it's already an AppError (the 404 above is not unexpected)
    if (error instanceof AppError) {
      throw error;
    }

    // Handle specific database errors
    if (error.code === '23514') {
      // Check constraint violation
      throw new AppError(
        'Review data violates database constraints',
        400,
        'CONSTRAINT_VIOLATION',
      );
    }

    // Log unexpected errors
    logger.error('Unexpected error updating review', {
      error: error.message,
      stack: error.stack,
      reviewId,
      userId,
    });

    // Otherwise wrap as generic error
    throw new AppError(
      'Failed to update review',
      500,
      'REVIEW_UPDATE_FAILED',
    );
  }
};

/**
 * Delete a review (soft deletion)
 * 
 * This operation marks the review as deleted without actually removing it from
 * the database. Soft-deleted reviews are excluded from all public queries but
 * preserved for potential restoration or auditing.
 * 
 * Authorization note: The controller must verify that the authenticated user
 * is the review author before calling this service method.
 * 
 * @param {string} reviewId - UUID of the review to delete
 * @param {string} userId - UUID of authenticated user (for authorization check)
 * @returns {Promise<Object>} Confirmation object with success message
 * @throws {AppError} If review not found or user unauthorized
 */
export const deleteReview = async (reviewId, userId) => {
  // Fetch current review to verify existence and authorization
  const currentReview = await ReviewModel.findReviewById(reviewId);
  if (!currentReview) {
    throw new AppError(REVIEW_REFUSALS.REVIEW_NOT_FOUND, 404, 'REVIEW_NOT_FOUND');
  }

  // Verify user is the review author (authorization check)
  if (currentReview.user_id !== userId) {
    throw new AppError(
      REVIEW_REFUSALS.NOT_OWN_REVIEW_DELETION,
      403,
      'UNAUTHORIZED_REVIEW_DELETION',
    );
  }

  try {
    await ReviewModel.executeInTransaction(async (client) => {
      // The author's account first, under a share lock, as updateReview does
      // (activeAccountSql.js). A delete that waited for the deletion of the
      // account came too late to have its text erased with the other
      // invisible reviews — it would leave a deleted review with its text
      // under «Гость»; it is refused, and the review stays visible under
      // «Гость», as every visible review of a deleted account (critic 2Г,
      // Phase 3.5 lens review).
      if (!await holdActiveAccount(client, userId)) {
        throw new AppError(ACCOUNT_INACTIVE_TEXT, 403, 'USER_INACTIVE');
      }

      // Soft delete the review
      const deleted = await ReviewModel.softDeleteReview(reviewId, client);
      if (!deleted) {
        throw new AppError(REVIEW_REFUSALS.REVIEW_NOT_FOUND, 404, 'REVIEW_NOT_FOUND');
      }

      // Update establishment aggregate statistics synchronously, in the same
      // transaction: the deleted review no longer counts toward ratings
      await ReviewModel.updateEstablishmentAggregates(currentReview.establishment_id, client);
    });

    logger.info('Review deleted successfully', {
      reviewId,
      userId,
      establishmentId: currentReview.establishment_id,
    });

    return {
      message: 'Review deleted successfully',
    };
  } catch (error) {
    // A refusal of the service itself — the account switched off, the review
    // gone meanwhile — goes back as it is, and it is not unexpected: no line
    // in the error journal, as in updateReview (the transaction has already
    // written its line, an info). Until 22.11.2026 the error line came first,
    // and every such refusal read as a server failure.
    if (error instanceof AppError) {
      throw error;
    }

    // Log unexpected errors
    logger.error('Unexpected error deleting review', {
      error: error.message,
      stack: error.stack,
      reviewId,
      userId,
    });

    // Otherwise wrap as generic error
    throw new AppError(
      'Failed to delete review',
      500,
      'REVIEW_DELETION_FAILED',
    );
  }
};

/**
 * Get establishment aggregate statistics
 * 
 * This is a utility function that returns the current aggregate statistics
 * for an establishment. It's useful for verification and debugging but not
 * typically exposed as a public API endpoint since aggregates are included
 * in establishment detail responses.
 * 
 * @param {string} establishmentId - UUID of the establishment
 * @returns {Promise<Object>} Object with average_rating and review_count
 * @throws {AppError} If establishment not found
 */
export const getEstablishmentAggregates = async (establishmentId) => {
  const establishmentExists = await ReviewModel.establishmentExists(establishmentId);
  if (!establishmentExists) {
    throw new AppError('Establishment not found', 404, 'ESTABLISHMENT_NOT_FOUND');
  }

  // The aggregates are stored in the establishments table, so we just need to query it
  // For now, we'll recalculate them to ensure accuracy
  const aggregates = await ReviewModel.updateEstablishmentAggregates(establishmentId);

  return aggregates;
};

/**
 * Check user's remaining review quota for rate limiting
 * 
 * This utility function returns how many reviews the user can still create today.
 * It's useful for client-side feedback and preventing unnecessary API calls.
 * 
 * @param {string} userId - UUID of the user
 * @returns {Promise<Object>} Object with current count, limit, and remaining quota
 */
export const getUserReviewQuota = async (userId) => {
  const rateLimitKey = `reviews:ratelimit:${userId}`;
  const currentCount = await getCounter(rateLimitKey);
  
  return {
    limit: RATE_LIMIT_MAX_REVIEWS,
    used: currentCount,
    remaining: Math.max(0, RATE_LIMIT_MAX_REVIEWS - currentCount),
    resetIn: secondsUntilMinskMidnight(), // Seconds until Minsk midnight — the counter's reset
  };
};

/**
 * Add or update a partner response to a review
 * 
 * Business rules:
 * - Review must exist and not be deleted
 * - Partner must own the establishment for the review
 * - One response per review (subsequent calls update existing response)
 * - Response text length validation handled by controller/validator
 * 
 * @param {string} reviewId - UUID of the review
 * @param {string} partnerId - UUID of the partner user
 * @param {string} responseText - Response content
 * @returns {Promise<Object>} Updated review with response data
 */
export const addPartnerResponse = async (reviewId, partnerId, responseText) => {
  const reviewWithEstablishment = await ReviewModel.getReviewWithEstablishment(reviewId);

  if (!reviewWithEstablishment || reviewWithEstablishment.is_deleted) {
    throw new AppError(REVIEW_REFUSALS.REVIEW_NOT_FOUND, 404, 'REVIEW_NOT_FOUND');
  }

  if (reviewWithEstablishment.partner_id !== partnerId) {
    throw new AppError(
      REVIEW_REFUSALS.NOT_OWN_ESTABLISHMENT_RESPONSE,
      403,
      'UNAUTHORIZED_PARTNER_RESPONSE',
    );
  }

  await ReviewModel.addPartnerResponse(reviewId, partnerId, responseText);

  // The UPDATE fired the rating trigger, which counts hidden reviews too;
  // the rating guests see is the visible-only recount, written last.
  await ReviewModel.updateEstablishmentAggregates(reviewWithEstablishment.establishment_id);

  const updatedReview = await ReviewModel.findReviewById(reviewId);

  // Notify review author, before the answer (see createReview)
  await NotificationService.notifyPartnerResponse(reviewId, reviewWithEstablishment.establishment_id)
    .catch(() => {});

  logger.info('Partner response saved', {
    reviewId,
    partnerId,
  });

  return updatedReview;
};

/**
 * Delete partner response from a review
 * 
 * @param {string} reviewId - UUID of the review
 * @param {string} partnerId - UUID of the partner user
 * @returns {Promise<Object>} Updated review without partner response
 */
export const deletePartnerResponse = async (reviewId, partnerId) => {
  const reviewWithEstablishment = await ReviewModel.getReviewWithEstablishment(reviewId);

  if (!reviewWithEstablishment || reviewWithEstablishment.is_deleted) {
    throw new AppError(REVIEW_REFUSALS.REVIEW_NOT_FOUND, 404, 'REVIEW_NOT_FOUND');
  }

  if (reviewWithEstablishment.partner_id !== partnerId) {
    throw new AppError(
      REVIEW_REFUSALS.NOT_OWN_ESTABLISHMENT_RESPONSE_DELETION,
      403,
      'UNAUTHORIZED_PARTNER_RESPONSE',
    );
  }

  const cleared = await ReviewModel.deletePartnerResponse(reviewId);

  // No response to delete: nothing was written, and there is nothing to say
  // but that — the answer carries no review.
  if (!cleared) {
    throw new AppError(REVIEW_REFUSALS.RESPONSE_NOT_FOUND, 404, 'RESPONSE_NOT_FOUND');
  }

  // Same as addPartnerResponse: recount after the trigger, visible only.
  await ReviewModel.updateEstablishmentAggregates(reviewWithEstablishment.establishment_id);

  const updatedReview = await ReviewModel.findReviewById(reviewId);

  logger.info('Partner response deleted', {
    reviewId,
    partnerId,
  });

  return updatedReview;
};

