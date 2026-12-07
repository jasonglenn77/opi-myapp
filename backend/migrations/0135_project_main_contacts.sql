-- 12/6 (owner): a job's main contact(s), picked by the PM on the Contacts tab.
-- Per job, not per customer: contacts.is_primary stays the customer's own flag.
-- Customer emails from the PM's steps go to the main contacts by default.
CREATE TABLE IF NOT EXISTS project_main_contacts (
  entity_id   VARCHAR(64) NOT NULL,
  contact_id  BIGINT NOT NULL,
  set_by      VARCHAR(255) NULL,
  set_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (entity_id, contact_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
