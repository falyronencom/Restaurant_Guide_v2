/**
 * A block holds after the account is deleted (the Coordinator's word,
 * 11.12.2026, thread «Отзыв без текста»).
 *
 * A moderator's block switches the account off (adminUserService.blockUser),
 * and its holder cannot delete it themself. But support deletes it when they
 * ask (scripts/delete-account.js): the address and the provider's number are
 * erased with it, and the same person opened a new account with the same
 * address, Google or Yandex. Now the deletion of a blocked account leaves a
 * MARK of the person — an HMAC-SHA256 of what they are recognised by: the
 * provider's account (the one linked last), a confirmed address
 * (reviewAuthorMarks.identitiesOf).
 *
 * Whom. A person a moderator blocked and nobody has unblocked since: the
 * account is off, and the journal's latest «user_block» or «user_unblock» is
 * a block by a moderator. An account the operator's script switched off last
 * (set-user-active.js writes the same entry, with no person and its own name),
 * or one switched off by hand and never blocked, leaves no mark: nothing says
 * what it was for.
 *
 * Where the new account is refused: where it proves for the first time whose
 * it is, as the person's switched-off account would be —
 * 403 ACCOUNT_DEACTIVATED (constants/authRefusals.js):
 *   - a first sign-in through Google or Yandex, whether it would make an
 *     account, take over an unconfirmed one or link a live one; and a later
 *     one that confirms the account's address (authService.authenticateWithOAuth);
 *   - the right code from the letter (authService.verifyEmailCode).
 * Registering with an address is let through: anyone may type someone else's,
 * and a refusal would tell a stranger that its owner was blocked — a taken
 * address says no more than «taken». Until the code is entered the account
 * cannot write reviews (EMAIL_NOT_VERIFIED), which is what a made-up address
 * would give the person anyway. An account that has proven whose it is before
 * is not asked again: nobody is signed out.
 *
 * What a mark gives away. No name, no address: the mark and the id of the
 * deleted account. Whoever holds both the database and the secret can test a
 * guess «was this address's holder blocked», and a guess that holds names
 * what the account's row still carries — as the marks beside reviews do. Hence
 * the same care: the secret outside the database, the table outside the
 * production snapshots (a restore from one forgets the marks).
 *
 * The switch is theirs too, REVIEW_AUTHOR_SECRET: not set — nothing is left
 * and nothing is looked up, and the table of migration 045 is not touched.
 * Changing it forgets the marks made before.
 *
 * A refusal by mistake (the mailbox has another holder now, the moderator has
 * changed their mind): the operator removes what that deleted account left —
 *   DELETE FROM blocked_person_marks
 *    WHERE mark IN (SELECT mark FROM blocked_person_marks
 *                    WHERE user_id = '<the deleted account>');
 * no secret is needed. By the mark: another deleted account on the same
 * mailbox left the same one. Which account it was, the journal tells, by the
 * day and the reason of the block:
 *   SELECT entity_id, created_at, new_data ->> 'reason' FROM audit_log
 *    WHERE action = 'user_block'
 *      AND entity_id IN (SELECT user_id FROM blocked_person_marks);
 * The person then signs in again, or asks for a new code.
 *
 * The deletion of an account never depends on any of this: whatever fails here
 * is undone to a savepoint and costs a line in the log.
 */

import pool from '../config/database.js';
import logger from '../utils/logger.js';
import {
  IDENTITY_SQL,
  UNDEFINED_TABLE,
  identitiesOf,
  markUnder,
  reviewAuthorSecret,
} from './reviewAuthorMarks.js';

/**
 * The marks of a person: one per identity.
 *
 * @param {string} secret
 * @param {Object} account - as identitiesOf reads it
 * @returns {Buffer[]} 32 bytes each
 */
export const blockMarksOf = (secret, account) =>
  identitiesOf(account).map((identity) => markUnder(secret, ['blocked-person', identity]));

/**
 * Whether the account is off because a moderator blocked it (module comment,
 * «Whom»). Read before the account is deleted: the deletion switches off too.
 *
 * @param {Object} db - pool or a client inside a transaction
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
export const isBlockedByModerator = async (db, userId) => {
  // by_operator as adminUserService.unblockUser reads it.
  const { rows } = await db.query(
    `SELECT al.action = 'user_block'
            AND NOT (al.user_id IS NULL AND COALESCE(al.new_data ? 'actor', FALSE)) AS by_moderator
       FROM users u
       JOIN audit_log al ON al.entity_type = 'user' AND al.entity_id = u.id
                        AND al.action IN ('user_block', 'user_unblock')
      WHERE u.id = $1 AND u.is_active IS FALSE
      ORDER BY al.created_at DESC, al.id DESC
      LIMIT 1`,
    [userId],
  );
  return rows[0]?.by_moderator === true;
};

const accountOf = async (db, userId) => (await db.query(IDENTITY_SQL, [userId])).rows[0];

/**
 * Leave the marks of a blocked person whose account is being deleted. Inside
 * the deletion's transaction, on the row it has locked, BEFORE the row is
 * erased and switched off. Never throws for a reason of its own.
 *
 * @param {Object} client - pg client inside a transaction
 * @param {string} userId
 * @returns {Promise<number|null>} marks left, 0 for a person not blocked;
 *   null — none could be: marks are off, or it failed
 */
export const leaveBlockMarks = async (client, userId) => {
  const secret = reviewAuthorSecret();
  if (!secret) return null;

  await client.query('SAVEPOINT blocked_person_marks');
  try {
    let marks = [];
    if (await isBlockedByModerator(client, userId)) {
      marks = blockMarksOf(secret, await accountOf(client, userId));
    }
    if (marks.length > 0) {
      await client.query(
        'INSERT INTO blocked_person_marks (mark, user_id) SELECT unnest($1::bytea[]), $2::uuid',
        [marks, userId],
      );
    }
    await client.query('RELEASE SAVEPOINT blocked_person_marks');
    return marks.length;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT blocked_person_marks');
    logger.error(error.code === UNDEFINED_TABLE
      ? 'Account deletion: no mark of the blocked person left — migration 045 is not applied'
      : 'Account deletion: no mark of the blocked person left', { userId, code: error.code, error: error.message });
    return null;
  }
};

/**
 * What deleting this account now will do to a moderator's block — for the
 * operator, before they confirm (scripts/delete-account.js).
 *
 * @param {Object} db - pool or a client
 * @param {string} userId
 * @returns {Promise<null|{heldBy: string[], lost: null|'off'|'no_table'|'no_identity'}>}
 *   null — no moderator's block; heldBy — what the mark will know the person
 *   by («google», «yandex», «mail»), empty when the block ends with the
 *   account, and then `lost` is why
 */
export const blockAfterDeletion = async (db, userId) => {
  if (!(await isBlockedByModerator(db, userId))) return null;
  if (!reviewAuthorSecret()) return { heldBy: [], lost: 'off' };
  const { rows } = await db.query("SELECT to_regclass('blocked_person_marks') IS NOT NULL AS applied");
  if (!rows[0].applied) return { heldBy: [], lost: 'no_table' };
  const heldBy = identitiesOf(await accountOf(db, userId)).map((identity) => identity.split(':')[0]);
  return { heldBy, lost: heldBy.length > 0 ? null : 'no_identity' };
};

/**
 * Whether this is a person whose blocked account was deleted. The caller names
 * only what the request has proven — never an address somebody merely typed.
 *
 * @param {Object} proven
 * @param {string} [proven.provider] - 'google' or 'yandex', with providerId
 * @param {string} [proven.providerId]
 * @param {string|null} [proven.email]
 * @returns {Promise<boolean>}
 */
export const isBlockedPerson = async ({ provider, providerId, email }) => {
  const secret = reviewAuthorSecret();
  if (!secret) return false;
  const marks = blockMarksOf(secret, {
    auth_method: provider, oauth_provider_id: providerId, email, email_verified: true,
  });
  if (marks.length === 0) return false;
  try {
    const { rows } = await pool.query(
      'SELECT EXISTS (SELECT 1 FROM blocked_person_marks WHERE mark = ANY($1::bytea[])) AS known',
      [marks],
    );
    return rows[0].known === true;
  } catch (error) {
    if (error.code !== UNDEFINED_TABLE) throw error;
    logger.error('New account: marks of blocked people not looked up — migration 045 is not applied');
    return false;
  }
};

/**
 * The same for the mailbox of an account, which its holder has just proven by
 * the code from the letter.
 *
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
export const isBlockedMailbox = async (userId) => {
  if (!reviewAuthorSecret()) return false;
  const account = await accountOf(pool, userId);
  return isBlockedPerson({ email: account?.email ?? null });
};
