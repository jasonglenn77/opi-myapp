-- What's new: PM Portal tabs tidied (Overview folded into Lifecycle, Kickoff
-- & Process became Checklists, Financials + Receipts became Money) and the
-- Daily Log removed everywhere.
INSERT INTO release_notes (title, body, page, tour_key, capability, published_at, created_by)
SELECT * FROM (
  SELECT 'Fewer tabs on each job' AS title, 'A job in the PM Portal now has eight tabs: Lifecycle, Work days, Checklists, Forms, Money, Documents, Contacts and Crew. The Overview tab''s details (PM, crews, travel and overage days, equipment, notes, crew leads to pick) are on the Lifecycle tab''s Job card. Kickoff & Process is now Checklists (the two kickoff checklists), and the job''s steps are on Lifecycle. Financials and Receipts are the two halves of the Money tab.' AS body, '#/pm' AS page, NULL AS tour_key, 'page.pm_portal' AS capability, NOW() AS published_at, 'release-pm-cleanup' AS created_by
  UNION ALL SELECT 'Project management on All Projects', 'The All Projects card that showed the old kick-off list and Daily Log now shows the PM Portal''s status for the job: its stage, steps done, the next step and anything overdue, with a link to the job in the PM Portal. The Daily Log is retired, and daily updates come from the crew''s forms.', '#/projects', NULL, 'page.assignment', NOW() - INTERVAL 1 SECOND, 'release-pm-cleanup'
) d
WHERE NOT EXISTS (SELECT 1 FROM release_notes WHERE created_by = 'release-pm-cleanup')
