-- The queue row is now written in the same transaction as the item it stands
-- for, and queueing an item again updates its row in place.
--
-- generation goes up by one each time the item is queued again. A worker that
-- read a row, embedded the text of that moment and comes back to store it can
-- tell from the number that a newer text is waiting.
--
-- item_failures and last_attempt_at are not read by anything yet. They are
-- added here, reserved for limiting failed attempts per item, so that the
-- queue table changes only once.

ALTER TABLE pending_embeddings ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 1;
ALTER TABLE pending_embeddings ADD COLUMN IF NOT EXISTS item_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pending_embeddings ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;
