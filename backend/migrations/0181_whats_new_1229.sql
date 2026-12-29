-- What's new (2026-12-29): year-over-year charts, portal messages, project map.
INSERT INTO release_notes (title, body, page, tour_key, capability, published_at, created_by)
SELECT * FROM (
  SELECT 'Bookings and revenue, year over year' AS title, 'The Bookings & revenue tab in Financials now charts each month with one line per year. Switch to Running total to see how the year is pacing, turn years on and off, and click a month to see what''s in it.' AS body, '#/financials?tab=bookings' AS page, NULL AS tour_key, 'page.financials' AS capability, NOW() AS published_at, 'release-1229' AS created_by
  UNION ALL
  SELECT 'Crews and customers can message the PM', 'Both portals have a Messages box on every job. What they write lands in the PM''s Messages and in the job''s Notes & office changes, and you answer from either place. To write first, open the job, then Notes & office changes, and press "Message the customer or a crew".', '#/messages', NULL, NULL, NOW(), 'release-1229'
  UNION ALL
  SELECT 'Project map', 'Every project on one map, under Run projects. Filter it by stage, PM, crew, dates, name or contract value, and click a pin to open the job.', '#/map', NULL, 'page.pm_portal', NOW(), 'release-1229'
) d
WHERE NOT EXISTS (SELECT 1 FROM release_notes WHERE created_by = 'release-1229');
