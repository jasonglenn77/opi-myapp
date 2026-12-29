-- What's new (2026-12-29, second round): estimating questions, Bill & Pay, retired pages, exact map, phone icon.
INSERT INTO release_notes (title, body, page, tour_key, capability, published_at, created_by)
SELECT * FROM (
  SELECT 'Estimating asks the questions for you' AS title, 'Drop an Outlook email straight into Estimating (new). Each step now asks what it needs, shows what OPI''s past quotes did, and updates the price as you answer. Anything you don''t know goes on a list for the customer. Dry and freezer areas are priced separately, and options stay out of the total.' AS body, '#/estimating' AS page, NULL AS tour_key, 'page.estimate' AS capability, NOW() AS published_at, 'release-1229b' AS created_by
  UNION ALL
  SELECT 'Everything due, in one place', 'Invoice & Pay Dates now shows everything coming in and going out: invoices, QuickBooks bills, crew pay, planned expenses and overhead, with what''s overdue first. The new Bills view lists every open bill, and its number opens it in QuickBooks. Crew pay past due now matches the Crews page, so that number is lower than before.', '#/pay-dates', NULL, 'page.pay_dates', NOW(), 'release-1229b'
  UNION ALL
  SELECT 'Three pages have moved', 'Running Jobs, All Projects and Issues are retired. Every job, with its costs, invoices and crew pay, is on the Projects Dashboard, and past-due bills are on Invoice & Pay Dates. Old links still work.', '#/pm', NULL, 'page.pm_portal', NOW(), 'release-1229b'
  UNION ALL
  SELECT 'Project map: exact addresses', 'Pins now sit at the job''s street address, and the full address is on each card. A dashed pin is approximate.', '#/map', NULL, 'page.pm_portal', NOW(), 'release-1229b'
  UNION ALL
  SELECT 'Add the app to your phone', 'On your phone, open the account menu and tap "Add to home screen" to get an OPI icon that opens the app full screen. Crews and customers can add their portals too.', NULL, NULL, NULL, NOW(), 'release-1229b'
) d
WHERE NOT EXISTS (SELECT 1 FROM release_notes WHERE created_by = 'release-1229b');
