-- Screenshots on feedback (2026-12-04, feedback #12). One row per image a person
-- attached when sending feedback (pasted, dropped, picked, or "Capture this page").
-- The file itself is in S3 under <S3_PREFIX>/feedback/<feedback id>/.
CREATE TABLE IF NOT EXISTS feedback_attachments (
  id            INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  feedback_id   INT          NOT NULL,
  s3_key        VARCHAR(512) NOT NULL,
  content_type  VARCHAR(64)  NOT NULL,
  size_bytes    INT          NOT NULL,
  filename      VARCHAR(255) NULL,
  uploaded_by   INT          NULL,
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_feedback_attachments_fb (feedback_id)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
