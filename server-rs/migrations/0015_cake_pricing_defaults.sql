-- The cake pricing calculator's saved defaults for an account (hourly rate,
-- profit margin, overhead, slice style, rounding), as one JSON object so the
-- calculator can grow without a migration per field. PUT /api/settings
-- validates the keys and ranges (routes/settings.rs, `cake_pricing`).
-- Additive and nullable: safe on a live database; NULL means "never saved",
-- and the calculator starts from its own defaults.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS cake_pricing JSONB;
