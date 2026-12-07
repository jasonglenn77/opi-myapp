-- 12/6: PM "Flag" / "Ask for help" on a job: reason + note, a bell alert to the
-- office and a red banner on the Projects dashboard until someone resolves it.
CREATE TABLE IF NOT EXISTS project_flags (
  id            BIGINT AUTO_INCREMENT PRIMARY KEY,
  entity_id     VARCHAR(64)  NOT NULL,
  kind          VARCHAR(16)  NOT NULL DEFAULT 'flag',   -- flag | help
  reason        VARCHAR(80)  NOT NULL,
  note          TEXT         NULL,
  raised_by     VARCHAR(255) NULL,
  raised_by_id  BIGINT       NULL,
  raised_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at   DATETIME     NULL,
  resolved_by   VARCHAR(255) NULL,
  resolve_note  TEXT         NULL,
  KEY idx_pf_entity (entity_id),
  KEY idx_pf_open (resolved_at)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
