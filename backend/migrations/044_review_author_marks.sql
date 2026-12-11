-- Migration 044: marks beside the reviews of deleted accounts.
--
-- «One person — one review of a place» must hold after the account is deleted
-- (the Coordinator's word, 11.12.2026): the reviews stay under «Гость», and
-- the same person could open a new account and review the place again. The
-- deletion leaves an HMAC of who the author was and which place it is; a new
-- review is checked against it (services/reviewAuthorMarks.js). No name, no
-- address, no date here — a mark and the review it stands beside. The row goes
-- with the review.
--
-- The code lives without the table: until REVIEW_AUTHOR_SECRET is set on the
-- server it neither writes nor reads it. Apply 044 first, set the secret after.
-- A new empty table; existing data is not touched. Repeatable.
--
-- Operator step: on production by hand, by a separate word of the Coordinator.

BEGIN;

-- The foreign key takes a lock on reviews that waits for its writers and holds
-- them back: 5 s at most; on a timeout nothing is applied — run it again.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS review_author_marks (
    mark bytea NOT NULL,
    review_id uuid NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
    PRIMARY KEY (mark, review_id),
    CONSTRAINT review_author_marks_mark_check CHECK (octet_length(mark) = 32)
);

CREATE INDEX IF NOT EXISTS idx_review_author_marks_review ON review_author_marks (review_id);

COMMIT;
