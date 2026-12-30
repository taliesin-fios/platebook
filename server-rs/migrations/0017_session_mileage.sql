-- Mileage in Profit & Loss.
--
-- sessions.miles_driven: round-trip miles the chef drove for the session
-- (one decimal place). NULL means "not recorded", which is every session that
-- exists before this.
--
-- settings.mileage_rate: the account's dollars-per-mile rate for Profit &
-- Loss. NULL means "not set": there is no default, because the right rate is
-- the chef's (their tax adviser's, or the IRS standard rate for the year).
--
-- sessions.mileage_rate: the account's rate copied onto the session when it
-- is first priced (miles saved while a rate is set, or a rate set while the
-- session has miles), so changing the rate for a new year doesn't change the
-- mileage of months already reported. NULL while the session has no miles or
-- the account had no rate; Profit & Loss counts those miles at $0 and asks
-- for a rate. routes/sessions.rs and routes/settings.rs keep it.
--
-- Additive and nullable (the checks allow NULL): safe on a live database, and
-- existing rows need nothing.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS miles_driven NUMERIC(7,1)
  CONSTRAINT sessions_miles_driven_nonnegative CHECK (miles_driven >= 0);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mileage_rate NUMERIC(6,3)
  CONSTRAINT sessions_mileage_rate_nonnegative CHECK (mileage_rate >= 0);
ALTER TABLE settings ADD COLUMN IF NOT EXISTS mileage_rate NUMERIC(6,3)
  CONSTRAINT settings_mileage_rate_nonnegative CHECK (mileage_rate >= 0);
