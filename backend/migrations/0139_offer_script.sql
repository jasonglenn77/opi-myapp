-- 12/7 (owner test feedback): the crew offer email as sent is kept on the offer,
-- so the crew boss can read it in the crew portal before accepting or declining.
ALTER TABLE work_offers
  ADD COLUMN script_html MEDIUMTEXT NULL,
  ADD COLUMN script_text MEDIUMTEXT NULL,
  ADD COLUMN emailed_to VARCHAR(500) NULL;
