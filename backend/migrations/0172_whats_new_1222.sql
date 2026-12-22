-- What's new (2026-12-22): Cash Flow rules, overhead by week, permissions per page.
INSERT INTO release_notes (title, body, page, tour_key, capability, published_at, created_by)
SELECT * FROM (
  SELECT 'Cash Flow follows one set of rules' AS title, 'Every dollar on a job is now in one place: a week, Past due or Not scheduled. Past-due invoices, bills and crew pay count in the balance. Planned invoices never sent and planned expenses whose date passed are shown but not counted. Each crew is tracked on its own, and a payment for another job no longer clears its pay. The info button at the top of the page has all the rules.' AS body, '#/cashflow' AS page, NULL AS tour_key, 'page.cashflow' AS capability, NOW() AS published_at, 'release-1222' AS created_by
  UNION ALL SELECT 'Click a project in Cash Flow to change it', 'Click a project name or any of its amounts. Its schedules open on the side, with what is past due or not scheduled on top.', '#/cashflow', NULL, 'page.cashflow', NOW() - INTERVAL 1 SECOND, 'release-1222'
  UNION ALL SELECT 'Overhead: change one week in the grid', 'Open Recurring overhead in Cash Flow, type an amount in a week and press Save for everyone. The cell stays highlighted, and history on the line shows who changed what. The Overhead button still changes a line for good.', '#/cashflow', NULL, 'page.cashflow', NOW() - INTERVAL 2 SECOND, 'release-1222'
  UNION ALL SELECT 'Permissions match the menu', 'Users and Roles list every page the way the menu does, with what each one opens. A page someone cannot open is no longer in their menu.', '#/users', NULL, 'page.users', NOW() - INTERVAL 3 SECOND, 'release-1222'
) d
WHERE NOT EXISTS (SELECT 1 FROM release_notes WHERE created_by = 'release-1222');
