-- 2026-12-14 (owner, Project Closeout rebuild): the PM's "Ready for closeout".
--
-- Jobs stay Underway past their end date. A job moves to the office's Closeout
-- list when its PM ticks "Ready for closeout" with a short checklist (completion
-- form signed, crew days confirmed, equipment off-rented and lodging released,
-- completion email sent, marketing videos, customer documents: each Done / Not
-- yet / N/A with a note). The office can send it back to the PM with a note.
--
-- One row per job (the latest hand-off). status:
--   ready      the PM marked it ready (it's in Closeout's "Ready for closeout")
--   sent_back  the office sent it back to the PM (cleared_*: who, when, why)
--   withdrawn  the PM took the mark back
-- Every change is also in the audit log (closeout.ready / closeout.sent_back /
-- closeout.ready_withdrawn). New table only: no existing data changes.
CREATE TABLE IF NOT EXISTS project_closeout_ready (
  entity_id VARCHAR(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  status VARCHAR(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'ready',
  ready_by_user_id INT NULL,
  ready_by VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL,
  ready_at DATETIME NULL,
  checklist JSON NULL,
  note VARCHAR(1000) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL,
  cleared_by_user_id INT NULL,
  cleared_by VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL,
  cleared_at DATETIME NULL,
  cleared_note VARCHAR(1000) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (entity_id),
  KEY idx_pcr_status (status, ready_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
