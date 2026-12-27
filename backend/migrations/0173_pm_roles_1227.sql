-- 2026-12-27 (owner): Jack, Kelly and Amy are project managers on the real app and
-- the sandbox. Lee, Chris and Luke stay administrators. Links each login to its PM
-- record and clears per-person exceptions, which would put hidden pages back.
INSERT INTO audit_log (actor_email, action, target_type, target_id, target_label, detail)
SELECT 'system:migration-0173', 'user.update', 'user', u.id, u.email,
       JSON_OBJECT('reason', 'Owner 12/27: project managers, not administrators.',
                   'changes', JSON_OBJECT('role', JSON_ARRAY(u.role, 'pm'),
                                          'project_manager_id', JSON_ARRAY(u.project_manager_id, p.id)))
FROM users u JOIN project_managers p ON p.email COLLATE utf8mb4_unicode_ci = u.email COLLATE utf8mb4_unicode_ci
WHERE u.email IN ('jack@onpointinstallers.com', 'kelly@onpointinstallers.com', 'amy@onpointinstallers.com')
  AND (u.role <> 'pm' OR NOT (u.project_manager_id <=> p.id));

DELETE o FROM user_permission_overrides o JOIN users u ON u.id = o.user_id
WHERE u.email IN ('jack@onpointinstallers.com', 'kelly@onpointinstallers.com', 'amy@onpointinstallers.com');

UPDATE users u JOIN project_managers p ON p.email COLLATE utf8mb4_unicode_ci = u.email COLLATE utf8mb4_unicode_ci
SET u.role = 'pm', u.project_manager_id = p.id
WHERE u.email IN ('jack@onpointinstallers.com', 'kelly@onpointinstallers.com', 'amy@onpointinstallers.com');
