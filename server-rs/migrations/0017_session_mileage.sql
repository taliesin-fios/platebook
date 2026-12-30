-- Mileage in Profit & Loss.
--
-- sessions.miles_driven: round-trip miles the chef drove for the session
-- (one decimal place). NULL means "not recorded", which is every session that
-- exists before this. Sessions store miles only, never a rate.
--
-- settings.mileage_rates: the account's dollars-per-mile rate for each year,
-- as a JSON object of year to rate, e.g. {"2025": 0.7}. Profit & Loss covers
-- one year and counts that year's miles at that year's rate, by session date,
-- so a session entered late still gets its own year's rate, a new year's rate
-- leaves past years as they were, and correcting a year's rate corrects that
-- year. A year with no entry has no rate: its miles count as $0 and Profit &
-- Loss asks for one. There is no default rate. routes/settings.rs validates
-- the keys (years 2000 to 2100) and rates (0 to 10, a tenth of a cent).
--
-- Additive: the new column is nullable, the other has a constant default, so
-- existing rows need nothing and the table isn't rewritten.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS miles_driven NUMERIC(7,1)
  CONSTRAINT sessions_miles_driven_nonnegative CHECK (miles_driven >= 0);
ALTER TABLE settings ADD COLUMN IF NOT EXISTS mileage_rates JSONB NOT NULL DEFAULT '{}'::jsonb
  CONSTRAINT settings_mileage_rates_object CHECK (jsonb_typeof(mileage_rates) = 'object');
