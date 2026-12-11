-- Rollback 044: forget who the authors of the deleted accounts' reviews were.
--
-- The marks cannot be made again: the addresses and the provider ids they were
-- made from are erased. The code keeps working without the table — a deletion
-- and a new review each cost a line in the log while REVIEW_AUTHOR_SECRET is
-- set, so remove the variable too. To switch the rule off and keep the marks,
-- remove the variable and leave the table alone.

BEGIN;

-- As in 044: wait for the locks at most 5 s; on a timeout nothing is dropped.
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS review_author_marks;

COMMIT;
