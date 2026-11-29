-- A send in progress, so two clicks (or two tabs) can't email the same
-- invoice, meal plan or booking confirmation twice.
--
-- Before a send, the route claims the row with one conditional UPDATE that
-- sets *_sending_until; a concurrent request waits on the row lock, then sees
-- the claim and is refused. Recording the outcome clears it. If the server
-- dies mid-send, the claim simply expires. Additive, nullable: safe on a live
-- database, and existing rows need nothing.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS email_sending_until TIMESTAMPTZ;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pdf_email_sending_until TIMESTAMPTZ;
ALTER TABLE client_intakes ADD COLUMN IF NOT EXISTS confirmation_sending_until TIMESTAMPTZ;
