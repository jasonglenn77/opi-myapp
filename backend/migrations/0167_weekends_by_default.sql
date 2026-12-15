-- 12/11 decision (owner + Ashley), applied to the PM work-day calendar 12/15:
-- weekends count as work days on every job unless marked off.
-- work_weekends: NULL = not chosen (weekends count), 1 = on, 0 = the PM turned them off.
-- Rows that other steps created (setup done, mark complete) took the old default 0
-- without anyone choosing it; they go back to NULL. A PM's own "off" (audited as
-- pm.workdays "weekend work off") is kept.
ALTER TABLE project_pm_status MODIFY work_weekends TINYINT(1) NULL DEFAULT NULL;

UPDATE project_pm_status s
SET s.work_weekends = NULL
WHERE s.work_weekends = 0
  AND NOT EXISTS (SELECT 1 FROM audit_log a
                  WHERE a.action = 'pm.workdays' AND a.target_id = s.entity_id
                    AND a.detail LIKE '%weekend work off%');
