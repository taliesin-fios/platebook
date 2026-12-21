-- Dietary notes get their own field. The client form's "Additional Dietary
-- Notes" box used to write into chef_notes, the same field as the Chef Notes
-- box, so one overwrote the other. Existing notes stay in chef_notes (there's
-- no way to tell which part was about diet). Additive, nullable: safe on a
-- live database, and existing rows need nothing.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS dietary_notes TEXT;
