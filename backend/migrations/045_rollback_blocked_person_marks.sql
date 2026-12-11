-- Rollback 045: forget the blocked people whose accounts were deleted.
--
-- The marks cannot be made again: the addresses and the provider numbers they
-- were made from are erased. The code keeps working without the table — while
-- REVIEW_AUTHOR_SECRET is set, the deletion of a blocked account and a new
-- account each cost a line in the log. That secret is the switch of the marks
-- beside reviews (044) too: remove the variable only to switch off both.

BEGIN;

-- As in 045: wait for the locks at most 5 s; on a timeout nothing is dropped.
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS blocked_person_marks;

COMMIT;
