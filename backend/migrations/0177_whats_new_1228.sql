-- What's new (2026-12-28): scope and site on the job page, messages in the job's notes.
INSERT INTO release_notes (title, body, page, tour_key, capability, published_at, created_by)
SELECT * FROM (
  SELECT 'Scope and site address at the top of a job' AS title, 'Open a job from the Projects Dashboard. The scope, the site address (with a map link) and the contact on the PO are under the job''s name. "See the full scope" opens the bill of materials from the estimate.' AS body, '#/pm' AS page, NULL AS tour_key, 'page.pm_portal' AS capability, NOW() AS published_at, 'release-1228' AS created_by
  UNION ALL
  SELECT 'Messages about a job stay with the job', 'Attach a project to a message and it''s also kept in that job''s Notes & office changes, with its replies. Everyone who works on the job can read it there.', '#/messages', NULL, NULL, NOW(), 'release-1228'
  UNION ALL
  SELECT 'Changing a crew takes the old one off the dates', 'Pick a new crew company in Project Setup and it replaces the old one on dates that haven''t started. If pay is still down for a crew that isn''t on the dates, the Crew pay step says so and moves it with one click.', '#/setup', NULL, 'page.assignment', NOW(), 'release-1228'
) d
WHERE NOT EXISTS (SELECT 1 FROM release_notes WHERE created_by = 'release-1228');
