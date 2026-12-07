-- 12/6 (owner): the Daily Update is filed per crew line (each crew on a job files
-- its own); other forms stay one per job. crew_row_id = the crew line
-- (project_schedule_item_work_crews.id, the same "row" the PM's work-day calendar
-- uses). NULL on older submissions and on one-per-job forms.
ALTER TABLE form_submissions ADD COLUMN crew_row_id BIGINT NULL AFTER crew_context;
ALTER TABLE form_submissions ADD KEY idx_fs_crew_row (project_qbo_id, crew_row_id);
