-- 12/6 (owner): a crew boss accepting in the crew portal no longer puts the crew
-- on the schedule. The offer waits as 'crew_accepted' until the office approves.
-- The office can also record an acceptance that came by phone, email or text,
-- with a note and the email/receipt attached (proof_document_id -> documents.id).
ALTER TABLE work_offers
  MODIFY response_note VARCHAR(1000) NULL,
  ADD COLUMN accepted_via VARCHAR(16) NULL,
  ADD COLUMN approved_at DATETIME NULL,
  ADD COLUMN approved_by_user_id BIGINT UNSIGNED NULL,
  ADD COLUMN proof_document_id BIGINT NULL;
