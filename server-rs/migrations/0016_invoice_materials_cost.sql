-- What the chef spent on materials for an invoice that has no session (a
-- cake order: ingredients, supplies and decorations), in dollars. Profit &
-- Loss subtracts it in the month the invoice is paid. Private to the chef:
-- never on the PDF, the email or the client's link.
-- An invoice with a session keeps using sessions.ingredient_cost instead.
-- Additive and nullable: safe on a live database; NULL means "not recorded",
-- which is every invoice that exists before this.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS materials_cost NUMERIC(12,2);
