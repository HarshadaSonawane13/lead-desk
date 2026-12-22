-- Make enquiry submissions idempotent.
-- NOTE: the unique index fails (and this whole migration rolls back, changing nothing) if the
-- leads table already holds the same non-null submission_id more than once. Check first with:
--   SELECT submission_id, COUNT(*) AS n, GROUP_CONCAT(id) AS lead_ids
--   FROM leads WHERE submission_id IS NOT NULL GROUP BY submission_id HAVING n > 1;
CREATE UNIQUE INDEX idx_leads_submission_id ON leads(submission_id) WHERE submission_id IS NOT NULL;

-- thank_you_claimed_at: a request is currently sending the thank-you email (lease).
-- thank_you_sent_at: the thank-you email was sent.
ALTER TABLE leads ADD COLUMN thank_you_claimed_at TEXT;
ALTER TABLE leads ADD COLUMN thank_you_sent_at TEXT;

-- Existing submissions were emailed before they were stored, so a retry must not email them again.
UPDATE leads
SET thank_you_sent_at = created_at
WHERE submission_id IS NOT NULL
  AND thank_you_sent_at IS NULL;
