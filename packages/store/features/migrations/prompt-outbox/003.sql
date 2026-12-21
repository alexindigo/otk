-- The Prompt Ledger: one record per prompt with a state that carries its
-- reason or evidence. Old outbox states map to the evidence they recorded.
CREATE TABLE prompt_ledger (
    position INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    intent TEXT NOT NULL CHECK (intent IN ('queue', 'steer')),
    created_at INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    payload TEXT,
    phase TEXT NOT NULL CHECK (phase IN ('admitted', 'waiting', 'handed', 'accepted', 'started', 'settled', 'withdrawn', 'unknown')),
    state TEXT NOT NULL CHECK (json_valid(state) AND json_extract(state, '$.phase') = phase),
    branch_scope TEXT,
    blocked_boundary TEXT,
    consent_boundary TEXT,
    linked_to TEXT,
    UNIQUE (session_id, message_id),
    CHECK ((payload IS NULL) = (phase IN ('started', 'withdrawn') OR (phase = 'settled' AND json_extract(state, '$.result') = 'ok'))),
    CHECK ((blocked_boundary IS NOT NULL) = (phase = 'waiting' AND json_extract(state, '$.reason') = 'consent'))
) STRICT;

INSERT INTO prompt_ledger (position, session_id, message_id, intent, created_at, fingerprint, payload, phase, state, branch_scope, blocked_boundary, consent_boundary)
SELECT position, session_id, message_id, intent, created_at, fingerprint, payload,
    CASE state
        WHEN 'queued' THEN 'admitted'
        WHEN 'needs-consent' THEN 'waiting'
        WHEN 'forwarding' THEN 'unknown'
        WHEN 'uncertain' THEN 'unknown'
        WHEN 'rejected' THEN 'settled'
        WHEN 'forwarded' THEN 'started'
        WHEN 'recalled' THEN 'withdrawn'
    END,
    CASE state
        WHEN 'queued' THEN json_object('phase', 'admitted')
        WHEN 'needs-consent' THEN json_object('phase', 'waiting', 'reason', 'consent')
        WHEN 'forwarding' THEN json_object('phase', 'unknown', 'evidence', 'handoff-interrupted')
        WHEN 'uncertain' THEN json_object('phase', 'unknown', 'evidence', 'no-receipt')
        WHEN 'rejected' THEN json_object('phase', 'settled', 'result', 'failed', 'reason', COALESCE(reason, 'The prompt was rejected before delivery.'))
        WHEN 'forwarded' THEN json_object('phase', 'started', 'evidence', 'before-upgrade')
        WHEN 'recalled' THEN json_object('phase', 'withdrawn', 'by', 'recall')
    END,
    branch_scope, blocked_boundary, consent_boundary
FROM prompt_outbox;

DROP TABLE prompt_outbox;
CREATE INDEX prompt_ledger_live ON prompt_ledger(session_id, position) WHERE payload IS NOT NULL;
CREATE INDEX prompt_ledger_link ON prompt_ledger(session_id, linked_to) WHERE linked_to IS NOT NULL;
