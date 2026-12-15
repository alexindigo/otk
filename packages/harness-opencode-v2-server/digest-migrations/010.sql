-- Explicit revocations are replayable if a reader retires while publishing.
CREATE TABLE opcv2_delivery_revoked (child_id TEXT PRIMARY KEY) WITHOUT ROWID;
