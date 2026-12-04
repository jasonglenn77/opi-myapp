-- 2026-12-04 (owner feedback #39): housing paid with the crew is typed on the
-- payment lines instead of spread over them automatically. housing = this
-- payment's housing part (amount = labor + housing). housing_edited = 1 when
-- someone typed it (the next open payment nobody typed takes the rest, so the
-- lines add up to the chosen housing amount).
ALTER TABLE project_payment_installments
  ADD COLUMN housing DECIMAL(12,2) NULL AFTER amount,
  ADD COLUMN housing_edited TINYINT(1) NOT NULL DEFAULT 0 AFTER housing;

-- Schedules that already include housing keep their payment amounts, and the
-- housing is written on the lines as typed, so nothing moves. When exactly one
-- payment equals the housing amount, that payment is the housing.
UPDATE project_payment_installments i
  JOIN project_payment_schedules s ON s.id = i.schedule_id
  JOIN (SELECT i2.schedule_id, COUNT(*) AS n FROM project_payment_installments i2
          JOIN project_payment_schedules s2 ON s2.id = i2.schedule_id
         WHERE s2.lodging_included > 0 AND i2.amount = s2.lodging_included GROUP BY i2.schedule_id) m ON m.schedule_id = i.schedule_id
  SET i.housing = s.lodging_included, i.housing_edited = 1
  WHERE m.n = 1 AND i.amount = s.lodging_included;

-- otherwise each payment carries housing in proportion to its amount
UPDATE project_payment_installments i
  JOIN project_payment_schedules s ON s.id = i.schedule_id
  JOIN (SELECT schedule_id, SUM(amount) AS t, SUM(housing IS NOT NULL) AS done FROM project_payment_installments GROUP BY schedule_id) x ON x.schedule_id = i.schedule_id
  SET i.housing = ROUND(s.lodging_included * i.amount / x.t, 2), i.housing_edited = 1
  WHERE s.lodging_included > 0 AND x.t > 0 AND x.done = 0;

-- the last payment takes the cents
UPDATE project_payment_installments i
  JOIN (SELECT s.id AS sid, s.lodging_included - SUM(i2.housing) AS diff,
               (SELECT i3.id FROM project_payment_installments i3 WHERE i3.schedule_id = s.id ORDER BY i3.seq DESC, i3.id DESC LIMIT 1) AS last_id
          FROM project_payment_schedules s JOIN project_payment_installments i2 ON i2.schedule_id = s.id
         WHERE s.lodging_included > 0 AND i2.housing_edited = 1
         GROUP BY s.id, s.lodging_included) d ON d.last_id = i.id
  SET i.housing = i.housing + d.diff
  WHERE ABS(d.diff) > 0.001;

-- What's new: the 12/4 housing note now describes typing housing on the lines
UPDATE release_notes SET body = 'Usually OPI books the housing. When the crew books its own, open the estimate''s crew pay card and answer Who pays for housing: Included in the crew''s payments, with the amount. A Housing column opens on the payments: type each payment''s housing there, and the next payment you haven''t typed takes the rest, so they add up to the amount. The offer and the 7 Notes payment schedule show Labor / Housing / Total for every payment, and the estimate''s Lodging plan drops by the same amount.'
  WHERE created_by = 'release-setup-baseline' AND title = 'Housing can be part of the crew''s payments';
