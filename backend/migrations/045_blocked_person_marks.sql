-- Migration 045: marks of blocked people whose accounts were deleted.
--
-- A moderator's block must hold after support deletes the account at its
-- holder's request (the Coordinator's word, 11.12.2026): the address and the
-- provider's number go with the account, and the same person could open a new
-- one. The deletion leaves an HMAC of who they are; a new account is checked
-- against it once it proves whose it is (services/blockedPersonMarks.js). No
-- name, no address, no date here — a mark and the id of the deleted account,
-- by which a mark left by mistake is removed.
--
-- The code lives without the table: until REVIEW_AUTHOR_SECRET is set on the
-- server it neither writes nor reads it. Apply 044 and 045 first, set the
-- secret after. A new empty table; existing data is not touched. Repeatable.
--
-- Operator step: on production by hand, by a separate word of the Coordinator.

BEGIN;

-- The foreign key takes a lock on users that waits for its writers and holds
-- them back: 5 s at most; on a timeout nothing is applied — run it again.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS blocked_person_marks (
    mark bytea NOT NULL,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (mark, user_id),
    CONSTRAINT blocked_person_marks_mark_check CHECK (octet_length(mark) = 32)
);

COMMIT;
