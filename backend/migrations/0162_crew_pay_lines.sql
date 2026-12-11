-- 2026-12-11 (owner + Ashley): crew pay lines per crew and date range.
--
-- Crew pay stays organized BY ESTIMATE (one project_payment_schedules row per
-- estimate), but each pay line can now name its own crew company and the date
-- range (project_schedule_items row) it pays for. Several crews can be paid
-- inside one estimate, by AMOUNT: this replaces the old "Split across crews"
-- percentages (project_estimate_crew_allocations), which are converted by a
-- separate reviewed script, never here.
--
-- crew_id NULL = the line follows its estimate's crew (project_payment_schedules
-- .crew_id), exactly as before. So existing rows need no backfill and keep
-- following the estimate's crew when Setup changes it; every reader resolves
-- the line's crew as COALESCE(i.crew_id, s.crew_id). Lines made in the new crew
-- pay step always store their crew. No amounts or dates change here.
ALTER TABLE project_payment_installments
  ADD COLUMN crew_id INT NULL AFTER schedule_id,
  ADD COLUMN schedule_item_id INT NULL AFTER crew_id,
  ADD KEY idx_ppi_crew (crew_id),
  ADD KEY idx_ppi_item (schedule_item_id);

-- Offers per crew per estimate, built from that crew's lines. A daily-rate offer
-- (pay_basis 'daily') is day_rate x est_days, paid for the days actually worked;
-- lines_json keeps the payment lines as they were offered.
ALTER TABLE work_offers
  ADD COLUMN pay_basis VARCHAR(8) NULL AFTER labor_amount,
  ADD COLUMN day_rate DECIMAL(10,2) NULL AFTER pay_basis,
  ADD COLUMN est_days DECIMAL(6,1) NULL AFTER day_rate,
  ADD COLUMN housing_amount DECIMAL(12,2) NULL AFTER est_days,
  ADD COLUMN lines_json JSON NULL AFTER housing_amount;
