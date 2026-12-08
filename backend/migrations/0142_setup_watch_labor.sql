-- 12/8 (owner, #45): a change to an approved estimate's contract labor (e.g. Ashley
-- adds a day to a daily-rate job) reopens the crew pay schedule in Project Setup, not
-- only the invoice schedule. est_labor = {estimate qbo_id: [doc number, contract
-- labor $]} as last seen. NULL = not seeded yet: the first pass after deploy only
-- records it (no re-reviews).
ALTER TABLE project_setup_watch ADD COLUMN est_labor JSON NULL;
