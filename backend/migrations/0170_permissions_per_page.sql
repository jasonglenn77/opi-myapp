-- 2026-12-22 (owner): one permission per page, and PMs see Sales, Marketing,
-- Start projects and Run projects only.
--
-- Until now most pages hung off page.customers or page.cashflow. Step 1 gives
-- every role and every per-person "allow" the pages it could already open, so
-- nobody but PMs sees a change. Step 2 sets the PM role to exactly what the
-- owner asked for and clears the per-person exceptions on PM logins (Leonardo's
-- 17 and TJ's 1), which would otherwise put the hidden pages back. The old
-- exceptions are kept in the audit log.
INSERT IGNORE INTO role_capabilities (role_id, capability)
SELECT rc.role_id, m.new_cap FROM role_capabilities rc JOIN (
  SELECT 'page.customers' AS old_cap, 'page.contacts' AS new_cap
  UNION ALL SELECT 'page.customers', 'page.customer_portal'
  UNION ALL SELECT 'page.customers', 'page.running'
  UNION ALL SELECT 'page.customers', 'page.tracker'
  UNION ALL SELECT 'page.customers', 'page.issues'
  UNION ALL SELECT 'page.customers', 'page.change_orders'
  UNION ALL SELECT 'page.customers', 'page.data_review'
  UNION ALL SELECT 'page.customers', 'page.cost_tags'
  UNION ALL SELECT 'page.customers', 'page.assumptions'
  UNION ALL SELECT 'page.estimate', 'page.contacts'
  UNION ALL SELECT 'page.cashflow', 'page.running'
  UNION ALL SELECT 'page.cashflow', 'page.crew_pay'
  UNION ALL SELECT 'page.cashflow', 'page.invoices'
  UNION ALL SELECT 'page.cashflow', 'page.pay_dates'
  UNION ALL SELECT 'page.cashflow', 'page.cost_tags'
  UNION ALL SELECT 'page.cashflow', 'page.cash_plan'
  UNION ALL SELECT 'page.cashflow', 'page.assumptions'
  UNION ALL SELECT 'page.assignment', 'page.closeout'
  UNION ALL SELECT 'page.financials', 'jobs.money'
) m ON m.old_cap = rc.capability COLLATE utf8mb4_unicode_ci;

INSERT IGNORE INTO role_capabilities (role_id, capability)
SELECT id, 'page.marketing' FROM roles WHERE name NOT IN ('crew_lead', 'crew_foreman');

INSERT IGNORE INTO user_permission_overrides (user_id, capability, effect)
SELECT o.user_id, m.new_cap, 'allow' FROM user_permission_overrides o JOIN (
  SELECT 'page.customers' AS old_cap, 'page.contacts' AS new_cap
  UNION ALL SELECT 'page.customers', 'page.customer_portal'
  UNION ALL SELECT 'page.customers', 'page.running'
  UNION ALL SELECT 'page.customers', 'page.tracker'
  UNION ALL SELECT 'page.customers', 'page.issues'
  UNION ALL SELECT 'page.customers', 'page.change_orders'
  UNION ALL SELECT 'page.customers', 'page.data_review'
  UNION ALL SELECT 'page.customers', 'page.cost_tags'
  UNION ALL SELECT 'page.customers', 'page.assumptions'
  UNION ALL SELECT 'page.cashflow', 'page.crew_pay'
  UNION ALL SELECT 'page.cashflow', 'page.invoices'
  UNION ALL SELECT 'page.cashflow', 'page.pay_dates'
  UNION ALL SELECT 'page.cashflow', 'page.cash_plan'
  UNION ALL SELECT 'page.assignment', 'page.closeout'
  UNION ALL SELECT 'page.financials', 'jobs.money'
) m ON m.old_cap = o.capability COLLATE utf8mb4_unicode_ci
JOIN users u ON u.id = o.user_id AND u.role <> 'pm'
WHERE o.effect = 'allow';

INSERT INTO audit_log (actor_email, action, target_type, target_id, target_label, detail)
SELECT 'system:migration-0170', 'perms.update', 'user', u.id, u.email,
       JSON_OBJECT('reason', 'Owner 12/22: PMs see Sales, Marketing, Start and Run projects only. Exceptions cleared.',
                   'removed', JSON_ARRAYAGG(CONCAT(o.effect, ' ', o.capability)))
FROM user_permission_overrides o JOIN users u ON u.id = o.user_id
WHERE u.role = 'pm' GROUP BY u.id, u.email;

DELETE o FROM user_permission_overrides o JOIN users u ON u.id = o.user_id WHERE u.role = 'pm';

DELETE rc FROM role_capabilities rc JOIN roles r ON r.id = rc.role_id WHERE r.name = 'pm';
INSERT IGNORE INTO role_capabilities (role_id, capability)
SELECT r.id, c.cap FROM roles r JOIN (
  SELECT 'page.estimate' AS cap UNION ALL SELECT 'page.contacts' UNION ALL SELECT 'page.customer_portal'
  UNION ALL SELECT 'page.marketing' UNION ALL SELECT 'page.assignment' UNION ALL SELECT 'page.schedule'
  UNION ALL SELECT 'page.running' UNION ALL SELECT 'page.dashboard' UNION ALL SELECT 'page.pm_portal'
  UNION ALL SELECT 'page.tracker' UNION ALL SELECT 'page.issues' UNION ALL SELECT 'page.closeout'
  UNION ALL SELECT 'page.change_orders' UNION ALL SELECT 'page.customers' UNION ALL SELECT 'project.view_all'
  UNION ALL SELECT 'assignment.edit_any' UNION ALL SELECT 'jobs.money'
) c WHERE r.name = 'pm';

UPDATE roles SET description = 'Sales, Marketing, Start and Run projects: sees and edits every project.' WHERE name = 'pm';

-- page.users never worked for anyone but an administrator (the page only answers
-- administrators), so it is no longer something to give out
DELETE FROM user_permission_overrides WHERE capability = 'page.users';
DELETE rc FROM role_capabilities rc JOIN roles r ON r.id = rc.role_id
WHERE rc.capability = 'page.users' AND r.name <> 'admin';
