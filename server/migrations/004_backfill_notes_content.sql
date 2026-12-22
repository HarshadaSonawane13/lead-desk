-- Migration 003's backfill used `WHERE content IS NOT NULL`, which matched no rows, so notes
-- written before 003 kept their text only in `body` and showed up empty. Copy it across now.
-- Only rows that still have no content are touched; `body` is kept.
UPDATE notes SET content = body WHERE content IS NULL;
