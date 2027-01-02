-- How a paid invoice was paid, beside when (`paid_at`). Until now marking an
-- invoice paid stamped `paid_at` with the moment of the click and nothing
-- else, so a check received on Dec 30 but marked on Jan 2 fell in the wrong
-- month (and tax year) in Profit & Loss and the accountant export, and cash,
-- check and app payments weren't recorded at all.
--
-- `payment_method` is one of a short fixed list of keys (the labels are the
-- app's own): cash, check, card (taken by the chef outside the app, e.g. a
-- card reader), bank_transfer, venmo, zelle, paypal, cash_app, other, and
-- stripe (the client paid online through the app's Stripe checkout; only the
-- webhook records it). NULL means not recorded: every invoice paid before
-- this change, and any the chef marks paid without picking one.
--
-- `payment_note` is an optional short note of the chef's (a check number),
-- one line of at most 200 characters (the server takes out line breaks and
-- other control characters before it writes it). Private, like the internal
-- notes: it isn't shown to the client.
--
-- Two nullable columns on an existing tenant table: its RLS policy already
-- covers them, nothing is backfilled, safe on a live database.
ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS payment_method TEXT
        CONSTRAINT invoices_payment_method_check CHECK (payment_method IN (
            'cash', 'check', 'card', 'bank_transfer', 'venmo', 'zelle',
            'paypal', 'cash_app', 'other', 'stripe'));

ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS payment_note TEXT
        CONSTRAINT invoices_payment_note_length CHECK (char_length(payment_note) <= 200);
