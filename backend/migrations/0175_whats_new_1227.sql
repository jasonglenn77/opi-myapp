-- What's new (2026-12-27): messages.
INSERT INTO release_notes (title, body, page, tour_key, capability, published_at, created_by)
SELECT * FROM (
  SELECT 'Send messages inside the app' AS title, 'Click the envelope next to the bell. You can write to one person, several people or everyone, and attach a project. A red number on the envelope means you have something new.' AS body, '#/messages' AS page, NULL AS tour_key, NULL AS capability, NOW() AS published_at, 'release-1227' AS created_by
) d
WHERE NOT EXISTS (SELECT 1 FROM release_notes WHERE created_by = 'release-1227');
