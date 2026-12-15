-- Migration for schema/181_person_expert_event.sql (beeline-kgyd.17): a mark may carry the reference to the request behind it.

ALTER TABLE person_expert_event ADD COLUMN reference TEXT;
COMMENT ON COLUMN person_expert_event.reference IS 'The request behind the mark, as the person who made it gave it (an email message id, an issue link), or NULL where none was given. Only the API takes one; the person''s page passes none.';
