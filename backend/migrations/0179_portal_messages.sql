-- 2026-12-29 (owner): crews and customers can write to the job's PM from their portal
-- (backend/app/messages/portal.py). One conversation per job and portal side, kept with
-- the staff messages so it lands in the PM's inbox and the job's notes.
--   portal      'crew' or 'customer' (NULL = staff only, never shown in a portal)
--   portal_key  the crew (work_crews.id) or the customer (QuickBooks id) it's with
ALTER TABLE staff_message_threads
  ADD COLUMN portal VARCHAR(10) NULL,
  ADD COLUMN portal_key VARCHAR(64) NULL,
  ADD COLUMN portal_name VARCHAR(255) NULL,
  ADD UNIQUE KEY uq_smt_portal (project_qbo_id, portal, portal_key);

-- A message written in a portal has sender_id 0 and the name to show.
ALTER TABLE staff_messages
  ADD COLUMN portal_sender VARCHAR(255) NULL,
  ADD COLUMN portal_email VARCHAR(255) NULL;

CREATE TABLE IF NOT EXISTS portal_message_reads (
  thread_id     BIGINT UNSIGNED NOT NULL,
  reader        VARCHAR(64) NOT NULL,        -- crew:<id> or cust:<portal login id>
  last_read_id  BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (thread_id, reader)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
