-- Home kitchen limits (California MEHKO mode), opt-in per account.
--
-- settings.home_kitchen: the account's home kitchen limits as one JSON
-- object, {"enabled": true, "meals_per_day": 30, "meals_per_week": 90,
-- "annual_sales": 110442}, like cake_pricing, so the feature can grow
-- without a migration per field. NULL means never turned on (off).
-- Turning it off keeps the numbers with "enabled": false. The values are the
-- chef's own (their county permit's); nothing here sets a default.
-- routes/home_kitchen.rs validates the keys and ranges on PUT /api/settings.
--
-- sessions.meals_served: how many meals a session serves, for those limits.
-- NULL means "not entered": the limits then count the session's serving
-- size. A whole number, 0 to 1,000.
--
-- sessions.prepared_at_home: the chef marked the session "Made in my home
-- kitchen". The limits cover only meals made in the chef's own permitted
-- home kitchen, not those cooked in a client's kitchen, so only sessions
-- with true count toward them. NULL means not marked either way (every
-- session that exists before this) and doesn't count, like false. The
-- new-session form ticks it by default while the limits are on.
--
-- Additive and nullable: existing rows need nothing and neither table is
-- rewritten.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS home_kitchen JSONB
  CONSTRAINT settings_home_kitchen_object CHECK (jsonb_typeof(home_kitchen) = 'object');
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS meals_served INTEGER
  CONSTRAINT sessions_meals_served_range CHECK (meals_served BETWEEN 0 AND 1000);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS prepared_at_home BOOLEAN;
