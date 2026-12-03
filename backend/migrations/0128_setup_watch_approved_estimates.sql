-- 2026-12-02 (feedback #11): Project Setup's change watcher now counts only
-- approved QuickBooks estimates (Accepted, Converted, Closed), so a Pending
-- change order no longer sends a job back to To do. Re-base the stored counts
-- to the same rule, so the first pass after this doesn't miss or invent a change.
UPDATE project_setup_watch w
LEFT JOIN (
  SELECT e, COUNT(*) AS n, SUM(total_amt) AS t FROM (
    SELECT customer_qbo_id AS e, total_amt, JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.TxnStatus')) AS st,
           ROW_NUMBER() OVER (PARTITION BY customer_qbo_id, COALESCE(doc_number, qbo_id) ORDER BY id DESC) AS rn
    FROM qbo_transactions WHERE entity_type = 'Estimate'
  ) x WHERE rn = 1 AND st IN ('Accepted', 'Converted', 'Closed') GROUP BY e
) a ON a.e = w.entity_id
SET w.est_n = COALESCE(a.n, 0), w.est_total = ROUND(COALESCE(a.t, 0), 2), w.checked_at = NOW()
