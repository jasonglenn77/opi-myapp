-- 12/16 (feedback #61, owner + Ashley): a crew pay line can be a daily rate.
-- pay_basis NULL/'lump' = the amount is typed; 'daily' = amount (labor part) is
-- day_rate x est_days, computed by the app on save. Everything that reads the
-- line's amount (Cash Flow, Crews page, Pay Fridays, crew portal, offers) is
-- unchanged; the rate and days are shown beside it.
ALTER TABLE project_payment_installments
  ADD COLUMN pay_basis VARCHAR(8) NULL,
  ADD COLUMN day_rate DECIMAL(12,2) NULL,
  ADD COLUMN est_days DECIMAL(8,2) NULL;
