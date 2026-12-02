-- PM Portal v2 Phase 1 (2026-11-24): a lifecycle step can be marked "not needed"
-- (Leo's milestones only had done). Same table, same keys, so ticks already made
-- on the Kickoff tab carry over.
ALTER TABLE project_milestones ADD COLUMN not_needed TINYINT(1) NOT NULL DEFAULT 0 AFTER done
