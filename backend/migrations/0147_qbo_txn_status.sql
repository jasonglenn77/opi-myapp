-- 2026-12-08 perf: the estimate status QuickBooks keeps inside raw_json
-- (TxnStatus: Pending / Accepted / Converted / Closed / Rejected) as its own
-- column, filled in by MySQL from raw_json on every insert/update (nothing in
-- the app writes it). Project Setup, Closeout, Pay Dates and the PM lifecycle
-- read the status of every estimate on every load; reading it from raw_json meant
-- loading ~59 MB of estimate JSON each time. With the index below those lookups
-- never touch raw_json (dev: 0.24s -> 0.05s per query, same results).
ALTER TABLE qbo_transactions
  ADD COLUMN txn_status VARCHAR(32)
    GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(raw_json, '$.TxnStatus'))) STORED;
CREATE INDEX idx_txn_cust_est
  ON qbo_transactions (customer_qbo_id, entity_type, doc_number, qbo_id, txn_status, txn_date, total_amt);
