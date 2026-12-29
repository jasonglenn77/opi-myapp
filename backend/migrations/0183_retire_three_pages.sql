-- 2026-12-29 (owner): Running Jobs, All Projects and Issues are retired; the
-- Projects Dashboard took over. Anyone who could open All Projects or Running
-- Jobs but not the dashboard would lose every way to look a job up (the office
-- staff role), so they get the dashboard (page.pm_portal) in its place.
-- The old permissions stay on the roles; nothing checks them any more.
INSERT IGNORE INTO role_capabilities (role_id, capability)
SELECT DISTINCT role_id, 'page.pm_portal' FROM role_capabilities
WHERE capability IN ('page.dashboard', 'page.running');

INSERT IGNORE INTO user_permission_overrides (user_id, capability, effect)
SELECT DISTINCT user_id, 'page.pm_portal', 'allow' FROM user_permission_overrides
WHERE capability IN ('page.dashboard', 'page.running') AND effect = 'allow';
