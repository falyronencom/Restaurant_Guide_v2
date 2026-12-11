/**
 * «One person — one review of a place», across accounts (the Coordinator's
 * word, 11.12.2026, thread «Отзыв без текста»).
 *
 * reviewModel.findExistingReview holds the rule within one account. Two ways
 * round it are closed here:
 *
 *   1. A deleted account. Its reviews stay under «Гость» and in the rating
 *      (decision 18.10.2026), its address and provider id are erased — so the
 *      same person opened a new account and reviewed the place again. Now the
 *      deletion leaves a MARK beside each such review: an HMAC-SHA256, under
 *      a secret of the server, of who the author was and which place it is.
 *      The author of a new review is hashed the same way and looked up.
 *   2. Several live accounts on one mailbox (ivan+1@example.com,
 *      ivan+2@example.com): compared by utils/mailbox.js. Nothing is stored.
 *
 * What a mark is. A person is known by two things: the provider's account
 * («google» + its number) and a confirmed address — one mark for each. An
 * unconfirmed address makes none: anyone may name someone else's, and its
 * owner would be refused a review they never wrote. The place is part of what
 * is hashed, so the marks of one person at two places have nothing in common.
 * A mark cannot be turned back into an address; whoever holds both the database
 * and the secret can test a guess — and a guess that holds names the author of
 * everything the deleted account's row still carries: its other reviews and
 * its bookings (reviews.user_id stays). Hence the secret outside the database,
 * and the table outside the production snapshots.
 *
 * Which reviews. Every one but those the person deleted themself: those they
 * have taken back, and at most one review of theirs is ever in the rating. One
 * a moderator hid or deleted keeps its mark — otherwise deleting the account
 * would undo the moderator's decision. A mark lives as long as the row of the
 * review (migration 044, ON DELETE CASCADE).
 *
 * The switch. REVIEW_AUTHOR_SECRET is at once the secret and the switch: not
 * set (or shorter than 32 characters) — no marks are left and none are looked
 * up, and the table of migration 044 is not touched. Marks made under one
 * secret do not match under another: changing it forgets the old ones. The
 * marks of blocked people (blockedPersonMarks.js) are under it as well.
 *
 * A refusal by mistake (the mailbox had another holder before): the operator
 * removes the marks of the place's reviews —
 *   DELETE FROM review_author_marks m USING reviews r
 *    WHERE r.id = m.review_id AND r.establishment_id = '<place>';
 * no secret is needed, and the price is the other deleted authors of that one
 * place.
 *
 * The deletion of an account never depends on any of this: whatever fails here
 * is undone to a savepoint and costs a line in the log.
 */

import { createHmac } from 'node:crypto';
import pool from '../config/database.js';
import logger from '../utils/logger.js';
import { mailboxKey } from '../utils/mailbox.js';

/** Below this the secret counts as not set (a random 32 bytes are 44 in base64). */
export const MIN_SECRET_LENGTH = 32;

/** PostgreSQL undefined_table: the schema predates migration 044 (or 045 — blockedPersonMarks.js). */
export const UNDEFINED_TABLE = '42P01';

/** The providers whose account number identifies a person. */
const PROVIDERS = new Set(['google', 'yandex']);

/**
 * The secret marks are made with, or null when marks are off. Read on every
 * call, like the site's secret (middleware/siteVisitor.js).
 *
 * @param {Object} [env=process.env]
 * @returns {string|null}
 */
export const reviewAuthorSecret = (env = process.env) => {
  const secret = env.REVIEW_AUTHOR_SECRET;
  return typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH ? secret : null;
};

/**
 * What a person is recognised by — here and in blockedPersonMarks.js.
 *
 * @param {Object} account - { auth_method, oauth_provider_id, email, email_verified }
 * @returns {string[]}
 */
export const identitiesOf = (account) => {
  const identities = [];
  if (PROVIDERS.has(account.auth_method) && account.oauth_provider_id) {
    identities.push(`${account.auth_method}:${account.oauth_provider_id}`);
  }
  const mailbox = account.email_verified === true ? mailboxKey(account.email) : null;
  if (mailbox) identities.push(`mail:${mailbox}`);
  return identities;
};

/**
 * One mark: an HMAC of `parts`, the first of which says what kind of mark it
 * is. As JSON: no two different inputs spell the same text.
 *
 * @param {string} secret
 * @param {string[]} parts
 * @returns {Buffer} 32 bytes
 */
export const markUnder = (secret, parts) =>
  createHmac('sha256', secret).update(JSON.stringify(parts), 'utf8').digest();

/**
 * The marks of a person at a place: one per identity.
 *
 * @param {string} secret
 * @param {Object} account - as identitiesOf reads it
 * @param {string} establishmentId
 * @returns {Buffer[]} 32 bytes each
 */
export const marksOf = (secret, account, establishmentId) => identitiesOf(account).map(
  // The id in lower case: a request may name the place in capitals, the
  // database never does.
  (identity) => markUnder(secret, ['review-author', identity, establishmentId.toLowerCase()]),
);

/** The account as identitiesOf reads it. */
export const IDENTITY_SQL = 'SELECT auth_method, oauth_provider_id, email, email_verified FROM users WHERE id = $1';

/**
 * Leave a mark beside each review of an account being deleted. Inside the
 * deletion's transaction, on the row it has locked, BEFORE the row is erased.
 * Never throws for a reason of its own (module comment).
 *
 * @param {Object} client - pg client inside a transaction
 * @param {string} userId
 * @returns {Promise<number|null>} marks left; null — none were: marks are off, or it failed
 */
export const leaveReviewMarks = async (client, userId) => {
  const secret = reviewAuthorSecret();
  if (!secret) return null;

  await client.query('SAVEPOINT review_author_marks');
  try {
    const account = (await client.query(IDENTITY_SQL, [userId])).rows[0];
    // Deleted by the person themself: deleted, not hidden before that, and no
    // moderator's entry says «deleted».
    const reviews = (await client.query(
      `SELECT r.id, r.establishment_id
         FROM reviews r
        WHERE r.user_id = $1
          AND NOT (r.is_deleted IS TRUE
                   AND r.is_visible IS NOT FALSE
                   AND NOT EXISTS (SELECT 1 FROM audit_log a
                                    WHERE a.entity_type = 'review' AND a.entity_id = r.id
                                      AND a.action = 'review_delete'))`,
      [userId],
    )).rows;

    const reviewIds = [];
    const marks = [];
    for (const review of reviews) {
      for (const mark of marksOf(secret, account, review.establishment_id)) {
        reviewIds.push(review.id);
        marks.push(mark);
      }
    }
    if (marks.length > 0) {
      await client.query(
        `INSERT INTO review_author_marks (review_id, mark)
         SELECT * FROM unnest($1::uuid[], $2::bytea[])`,
        [reviewIds, marks],
      );
    }
    await client.query('RELEASE SAVEPOINT review_author_marks');
    return marks.length;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT review_author_marks');
    logger.error(error.code === UNDEFINED_TABLE
      ? 'Account deletion: no review marks left — migration 044 is not applied'
      : 'Account deletion: no review marks left', { userId, code: error.code, error: error.message });
    return null;
  }
};

/**
 * Whether one of these marks stands beside a review.
 *
 * @param {Buffer[]} marks
 * @returns {Promise<boolean>}
 */
const markIsKnown = async (marks) => {
  try {
    const { rows } = await pool.query(
      'SELECT EXISTS (SELECT 1 FROM review_author_marks WHERE mark = ANY($1::bytea[])) AS known',
      [marks],
    );
    return rows[0].known === true;
  } catch (error) {
    if (error.code !== UNDEFINED_TABLE) throw error;
    logger.error('New review: marks of deleted accounts not looked up — migration 044 is not applied');
    return false;
  }
};

/**
 * Whether this person has reviewed the place from another account — a live one
 * on the same mailbox, or one deleted since.
 *
 * @param {string} userId - the author of the new review
 * @param {string} establishmentId
 * @returns {Promise<boolean>}
 */
export const reviewedFromAnotherAccount = async (userId, establishmentId) => {
  const account = (await pool.query(IDENTITY_SQL, [userId])).rows[0];
  if (!account) return false;

  const mailbox = account.email_verified === true ? mailboxKey(account.email) : null;
  if (mailbox) {
    // Any review, hidden and deleted ones included — as findExistingReview
    // reads the rule within one account.
    const others = await pool.query(
      `SELECT DISTINCT u.email
         FROM reviews r JOIN users u ON u.id = r.user_id
        WHERE r.establishment_id = $1 AND r.user_id <> $2
          AND u.email IS NOT NULL AND u.email_verified = TRUE`,
      [establishmentId, userId],
    );
    if (others.rows.some(({ email }) => mailboxKey(email) === mailbox)) return true;
  }

  const secret = reviewAuthorSecret();
  if (!secret) return false;
  const marks = marksOf(secret, account, establishmentId);
  return marks.length > 0 && markIsKnown(marks);
};
