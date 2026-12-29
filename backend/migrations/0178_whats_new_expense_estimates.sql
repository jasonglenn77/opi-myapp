-- What's new (2026-12-28): expense cards compare the schedule with today's accepted estimates.
INSERT INTO release_notes (title, body, page, tour_key, capability, published_at, created_by)
SELECT * FROM (
  SELECT 'Expense schedules now count change orders' AS title, 'In Project Setup, each expense type shows what the accepted estimates have today, change orders included. "Schedule short" means part of it has no date yet: press Re-balance to spread it over the rows, or Keep it to leave it. Cash Flow''s numbers didn''t change.' AS body, '#/setup' AS page, NULL AS tour_key, 'page.assignment' AS capability, NOW() AS published_at, 'release-1228b' AS created_by
) d
WHERE NOT EXISTS (SELECT 1 FROM release_notes WHERE created_by = 'release-1228b');
