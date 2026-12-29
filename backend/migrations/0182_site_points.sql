-- Project map: where each site address is, worked out from Census street data on our
-- own server (app/pm/streets.py). A cache: safe to empty, it fills itself again.
CREATE TABLE IF NOT EXISTS site_points (
  address_key CHAR(40) NOT NULL PRIMARY KEY,
  address VARCHAR(400) NOT NULL,
  level VARCHAR(10) NULL,
  lat DECIMAL(9,6) NULL,
  lon DECIMAL(9,6) NULL,
  street VARCHAR(120) NULL,
  ver INT NOT NULL DEFAULT 1,
  tries INT NOT NULL DEFAULT 0,
  checked_at DATETIME NULL
);
