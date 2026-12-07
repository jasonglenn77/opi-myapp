-- 12/6 (owner): the customer portal shows only documents OPI chose to share or
-- the customer sent us. NULL = the default rule (app/custportal/sharing.py);
-- 1 / 0 = the office switched it on / off for this file.
ALTER TABLE documents
  ADD COLUMN customer_share TINYINT(1) NULL,
  ADD COLUMN share_set_by VARCHAR(255) NULL,
  ADD COLUMN share_set_at DATETIME NULL;
