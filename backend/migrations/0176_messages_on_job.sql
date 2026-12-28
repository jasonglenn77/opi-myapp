-- A message with a project attached is also kept in that job's notes (12/28, owner).
-- Conversations started before this were written as private, so they stay out.
ALTER TABLE staff_message_threads ADD COLUMN on_job TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE staff_message_threads ADD KEY ix_smt_project (project_qbo_id, on_job);
