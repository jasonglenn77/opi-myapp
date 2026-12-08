-- 12/7 (owner): show a crew's field code on the Projects Dashboard Crew tab and on
-- Teams after it's set. Login still checks code_hash; code_enc is an encrypted copy
-- (key derived from JWT_SECRET, app/crewauth/routes.py) shown only to people who may
-- manage that code. Codes set before this stay hidden until a new code is set.
ALTER TABLE crew_passcodes ADD COLUMN code_enc VARCHAR(255) NULL AFTER code_hash;
