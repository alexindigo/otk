CREATE TABLE prompt_outbox (
    position INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    intent TEXT NOT NULL CHECK (intent IN ('queue', 'steer')),
    created_at INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    payload TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued', 'forwarding', 'uncertain', 'rejected', 'forwarded', 'recalled')),
    reason TEXT,
    UNIQUE (session_id, message_id),
    CHECK ((payload IS NULL) = (state IN ('forwarded', 'recalled')))
) STRICT;

CREATE INDEX prompt_outbox_live ON prompt_outbox(session_id, position) WHERE payload IS NOT NULL;
