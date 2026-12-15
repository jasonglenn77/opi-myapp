-- 2026-12-14 (owner): the PM's start-up steps, in order, on the job's working page.
--
-- After the office assigns a PM, the PM gets the job ready: (1) assigned and told,
-- (2) customer kickoff call scheduled + kickoff sheet filled, (3) project reviewed
-- (schedule dates, estimated dates, crew company, BOM, financials), (4) crew lead
-- assigned or "not known yet", (5) crew work days checked on the calendar, (6) crew
-- kickoff call scheduled, (7) crew forms set for the right days, (8) "Ready to start".
-- Several steps are completed by the job's own data (the kickoff checklists' call
-- dates, the crew leads on the schedule, the PM's Management setup). This table
-- keeps what the PM (or the office on their behalf) ticks, with who and when:
--
--   step_key      customer_call | crew_call       state scheduled (+ scheduled_at) or not_needed
--                 review_dates | review_est | review_crew | review_bom | review_money
--                 crew_lead (not_needed = "not known yet") | workdays | forms | ready
--   state         done | not_needed | scheduled  (no row = not done)
--   note          required for not_needed (why)
--
-- Every change is also in the audit log (pm.startup_step). New table only: no
-- existing data changes.
CREATE TABLE IF NOT EXISTS pm_startup_steps (
  id BIGINT NOT NULL AUTO_INCREMENT,
  entity_id VARCHAR(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  step_key VARCHAR(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  state VARCHAR(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'done',
  scheduled_at DATETIME NULL,
  note VARCHAR(500) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL,
  by_user_id BIGINT NULL,
  by_name VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL,
  at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_pm_startup (entity_id, step_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
