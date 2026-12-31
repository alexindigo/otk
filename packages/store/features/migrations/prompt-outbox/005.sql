-- Human input keeps its original custody constraint. Automation may release
-- uncertain/failed input because it must never become a recoverable draft.
-- A later native queued receipt may accept that already payload-free row.
ALTER TABLE prompt_ledger RENAME TO prompt_ledger_before_automation;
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
    kind TEXT NOT NULL DEFAULT 'prompt' CHECK (kind IN ('prompt', 'command', 'shell')),
    origin_json TEXT,
    automation_json TEXT,
    UNIQUE (session_id, message_id),
    CHECK (
      (payload IS NULL) = (phase IN ('started', 'withdrawn') OR (phase = 'settled' AND json_extract(state, '$.result') = 'ok'))
      OR (automation_json IS NOT NULL AND payload IS NULL AND (phase IN ('unknown', 'accepted') OR (phase = 'settled' AND json_extract(state, '$.result') != 'ok')))
    ),
    CHECK ((blocked_boundary IS NOT NULL) = (phase = 'waiting' AND json_extract(state, '$.reason') = 'consent'))
) STRICT;
INSERT INTO prompt_ledger (
    position,session_id,message_id,intent,created_at,fingerprint,payload,phase,state,
    branch_scope,blocked_boundary,consent_boundary,linked_to,kind
)
SELECT position,session_id,message_id,intent,created_at,fingerprint,payload,phase,state,
    branch_scope,blocked_boundary,consent_boundary,linked_to,kind
FROM prompt_ledger_before_automation;
DROP TABLE prompt_ledger_before_automation;
CREATE INDEX prompt_ledger_live ON prompt_ledger(session_id, position) WHERE payload IS NOT NULL;
CREATE INDEX prompt_ledger_link ON prompt_ledger(session_id, linked_to) WHERE linked_to IS NOT NULL;
CREATE INDEX prompt_ledger_message ON prompt_ledger(message_id);
