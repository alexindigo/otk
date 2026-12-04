CREATE TABLE prompt_outbox_v2 (
    position INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    intent TEXT NOT NULL CHECK (intent IN ('queue', 'steer')),
    created_at INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    payload TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued', 'forwarding', 'uncertain', 'rejected', 'needs-consent', 'forwarded', 'recalled')),
    reason TEXT,
    branch_scope TEXT,
    blocked_boundary TEXT,
    consent_boundary TEXT,
    UNIQUE (session_id, message_id),
    CHECK ((payload IS NULL) = (state IN ('forwarded', 'recalled'))),
    CHECK ((blocked_boundary IS NOT NULL) = (state = 'needs-consent'))
) STRICT;

INSERT INTO prompt_outbox_v2 (position, session_id, message_id, intent, created_at, fingerprint, payload, state, reason)
SELECT position, session_id, message_id, intent, created_at, fingerprint, payload, state, reason FROM prompt_outbox;

DROP TABLE prompt_outbox;
ALTER TABLE prompt_outbox_v2 RENAME TO prompt_outbox;
CREATE INDEX prompt_outbox_live ON prompt_outbox(session_id, position) WHERE payload IS NOT NULL;
