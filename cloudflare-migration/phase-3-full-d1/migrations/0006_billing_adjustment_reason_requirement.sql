ALTER TABLE billing_adjustments
ADD COLUMN reason_required INTEGER NOT NULL DEFAULT 1;
