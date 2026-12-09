-- Marketing page (12/9): staff send photos, videos, ideas and website requests
-- for marketing to build from; also holds plans like the 2027 social schedule.
-- Files live in `documents` (entity_type 'marketing', entity_id = this id).
CREATE TABLE IF NOT EXISTS marketing_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  kind VARCHAR(20) NOT NULL,
  title VARCHAR(200) NOT NULL,
  details TEXT NULL,
  use_for VARCHAR(20) NULL,
  job_ref VARCHAR(120) NULL,
  link_url VARCHAR(500) NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'new',
  submitted_by_user_id INT NULL,
  submitted_by_name VARCHAR(160) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_marketing_kind (kind, created_at)
);
