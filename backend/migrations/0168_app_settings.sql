-- 0168: app-wide settings (key/value), shared by everyone.
--   crew_portal.pay_and_leads: the master switch "Crews can see pay & lead checklists"
--   (Crews page, 12/16 owner decision). OFF by default: crew bosses see the crew
--   portal exactly as before; staff previews (View as crew boss / lead) show the new
--   pay and crew-lead views either way. Changed on the Crews page, audited.

CREATE TABLE IF NOT EXISTS app_settings (
  skey       VARCHAR(64) NOT NULL PRIMARY KEY,
  svalue     VARCHAR(255) NULL,
  updated_by VARCHAR(255) NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

INSERT IGNORE INTO app_settings (skey, svalue, updated_by) VALUES ('crew_portal.pay_and_leads', '0', 'migration 0168');
