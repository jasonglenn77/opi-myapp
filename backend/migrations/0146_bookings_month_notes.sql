-- 2026-12-08: Financials > Bookings & revenue. Notes on a month's number, e.g. a
-- payment counted here that the old emailed workbook left out. Anyone internal can
-- add or edit one (edits go to audit_log). ref_type/ref_qbo_id point at the
-- QuickBooks payment or estimate the note is about, so the page can show it.
CREATE TABLE IF NOT EXISTS bookings_month_notes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ym CHAR(7) NOT NULL,
  kind VARCHAR(16) NULL,
  note TEXT NOT NULL,
  ref_type VARCHAR(16) NULL,
  ref_qbo_id VARCHAR(64) NULL,
  created_by_email VARCHAR(255) NULL,
  updated_by_email VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_bmn_ym (ym)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Same collation as the QuickBooks tables it is compared with (a table made before
-- this line had the server default).
ALTER TABLE bookings_month_notes CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Owner 12/8: note the $100,000 Precision Integrators payment dated 2/4/26. Seeded
-- once, only if that payment exists and has no note yet.
INSERT INTO bookings_month_notes (ym, kind, note, ref_type, ref_qbo_id, created_by_email, updated_by_email)
SELECT '2026-02', 'revenue',
       'Note from the app team (12/8/26): this $100,000 Precision Integrators payment dated 2/4/26 is counted in February revenue here, but it was not in the old emailed workbook. QuickBooks records it as a customer payment, so the app counts it. If it was a deposit or prepayment left out on purpose, say so here.',
       'payment', t.qbo_id, 'app team', 'app team'
FROM qbo_transactions t
JOIN qbo_customers q ON q.qbo_id = t.customer_qbo_id
WHERE t.entity_type = 'Payment' AND t.txn_date = '2026-02-04' AND t.total_amt = 100000
  AND q.display_name LIKE 'Precision Integrators%'
  AND NOT EXISTS (SELECT 1 FROM (SELECT ref_qbo_id FROM bookings_month_notes) x WHERE x.ref_qbo_id = t.qbo_id)
LIMIT 1;
