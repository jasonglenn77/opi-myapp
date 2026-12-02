-- PM Portal v2 (2026-11-25, owner): the PM sets up how a job is managed and
-- records the days crews worked, and marks the job complete for Closeout.

-- One row per crew line per day the PM changed or confirmed. Days with no row
-- follow the plan: the crew line's dates, weekdays (weekends too when the job
-- works weekends), less the job's days off and the crew's time off.
--   planned  NULL = as planned, 1 = added, 0 = taken off
--   worked   NULL = not confirmed, 1 = worked, 0 = didn't work (reason)
CREATE TABLE IF NOT EXISTS project_crew_days (
  id INT AUTO_INCREMENT PRIMARY KEY,
  entity_id VARCHAR(40) NOT NULL,
  crew_row_id INT NOT NULL,
  company_id INT NULL,
  day DATE NOT NULL,
  planned TINYINT(1) NULL,
  worked TINYINT(1) NULL,
  reason VARCHAR(40) NULL,
  note VARCHAR(255) NULL,
  source VARCHAR(20) NOT NULL DEFAULT 'pm',
  updated_by_user_id INT NULL,
  updated_by_email VARCHAR(255) NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_crew_day (entity_id, crew_row_id, day),
  KEY idx_crew_days_job (entity_id, day)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The PM's side of a job: weekend work, management setup done, and complete.
CREATE TABLE IF NOT EXISTS project_pm_status (
  entity_id VARCHAR(40) NOT NULL PRIMARY KEY,
  work_weekends TINYINT(1) NOT NULL DEFAULT 0,
  setup_done_at DATETIME NULL,
  setup_done_by VARCHAR(255) NULL,
  completed_on DATE NULL,
  completed_at DATETIME NULL,
  completed_by_user_id INT NULL,
  completed_by VARCHAR(255) NULL,
  complete_note TEXT NULL,
  complete_missing TEXT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
