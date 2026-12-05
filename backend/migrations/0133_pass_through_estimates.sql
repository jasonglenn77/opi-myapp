-- 2026-12-04 (owner feedback #38): pass-through estimates. Some estimates, like
-- 7651's $5,000 "Permit Running", are billed to the customer and then paid out
-- again at about the same amount when the permit bill arrives. Marking the
-- estimate pass-through (in Project Setup) means: no PM, crew, dates or crew pay
-- for it, its estimate costs aren't planned, and once it's invoiced the cash flow
-- plans a bill for the invoiced amount, so the money in and out cancel instead
-- of showing as income.
ALTER TABLE project_estimate_billing
  ADD COLUMN pass_through TINYINT(1) NOT NULL DEFAULT 0 AFTER confirmed_by_user_id,
  ADD COLUMN pass_through_by VARCHAR(255) NULL AFTER pass_through,
  ADD COLUMN pass_through_at DATETIME NULL AFTER pass_through_by;

INSERT INTO release_notes (title, body, page, tour_key, capability, published_at, created_by)
SELECT * FROM (
  SELECT 'Pass-through estimates (permits)' AS title, 'An estimate the customer pays that OPI pays straight back out, like a permit, can be marked Pass-through on Project Setup (Estimates, under the job''s steps). The job then needs no PM, crew, dates or crew pay for that estimate, and Cash Flow stops counting it as income: once it''s invoiced, a bill for the same amount is planned two weeks after the customer is expected to pay. Setup suggests the mark for estimates that only have permit lines.' AS body, '#/setup' AS page, NULL AS tour_key, 'page.customers' AS capability, NOW() AS published_at, 'release-pass-through' AS created_by
) d
WHERE NOT EXISTS (SELECT 1 FROM release_notes WHERE created_by = 'release-pass-through')
