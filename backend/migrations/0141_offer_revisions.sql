-- 12/8 (owner): "Change offer" on an accepted crew offer. The accepted offer is set
-- aside (status 'withdrawn' + replaced_at, so every reader that skips withdrawn
-- offers keeps working), the crew stays on the job, and the next offer sent for the
-- same estimate is the "Revised offer" (replaces_offer_id points at the one it
-- replaces). The crew accepts again and the office approves again.
ALTER TABLE work_offers
  ADD COLUMN replaced_at DATETIME NULL,
  ADD COLUMN replaced_by_user_id BIGINT UNSIGNED NULL,
  ADD COLUMN replaces_offer_id BIGINT NULL;
