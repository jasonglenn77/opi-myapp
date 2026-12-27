-- 2026-12-27 (owner): messages between staff inside the app (backend/app/messages).
-- A conversation has people in it. last_read_id is the newest message each has seen.
CREATE TABLE IF NOT EXISTS staff_message_threads (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  subject          VARCHAR(200) NOT NULL,
  to_everyone      TINYINT(1) NOT NULL DEFAULT 0,
  parent_id        BIGINT UNSIGNED NULL,          -- private reply to an "everyone" message
  project_qbo_id   VARCHAR(64) NULL,
  project_name     VARCHAR(255) NULL,
  created_by       BIGINT UNSIGNED NOT NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_parent (parent_id, created_by)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS staff_message_people (
  thread_id        BIGINT UNSIGNED NOT NULL,
  user_id          BIGINT UNSIGNED NOT NULL,
  last_read_id     BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (thread_id, user_id),
  KEY idx_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS staff_messages (
  id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  thread_id        BIGINT UNSIGNED NOT NULL,
  sender_id        BIGINT UNSIGNED NOT NULL,
  body             TEXT NOT NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_thread (thread_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
