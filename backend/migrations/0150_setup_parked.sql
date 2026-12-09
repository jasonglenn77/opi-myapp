-- 2026-12-08 (owner + Ashley): "Parked: revisit later" in Project Setup.
--
-- Ashley sometimes gets a job, creates it in QuickBooks and assigns a PM, but
-- doesn't know yet when it will be scheduled. Parking takes it off her To do list
-- (it shows under the Parked tab) with a note and an OPTIONAL revisit date: on
-- that date it comes back to To do and the person who parked it gets a bell.
-- Without a date it stays parked until someone clicks Unpark.
--
-- A Setup list state only: parking changes no dates, schedules or Cash Flow.
-- One open row (ended_at NULL) per subject; subject = the Setup job key
-- (the QuickBooks project id, or opp:<id> before the project exists).
CREATE TABLE IF NOT EXISTS project_setup_parked (
  id                 INT AUTO_INCREMENT PRIMARY KEY,
  subject            VARCHAR(64) NOT NULL,
  note               VARCHAR(1000) NOT NULL,
  revisit_on         DATE NULL,
  parked_by_user_id  INT NULL,
  parked_by          VARCHAR(255) NULL,
  parked_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at           DATETIME NULL,
  ended_by           VARCHAR(255) NULL,
  ended_how          VARCHAR(16) NULL,      -- unparked | revisit
  KEY idx_psp_open (ended_at, subject),
  KEY idx_psp_due (ended_at, revisit_on)
);
