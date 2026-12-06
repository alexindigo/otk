-- Every composer send is a ledger record: a prompt, a slash command or a
-- shell command. Records written before keep their prompt kind.
ALTER TABLE prompt_ledger ADD COLUMN kind TEXT NOT NULL DEFAULT 'prompt' CHECK (kind IN ('prompt', 'command', 'shell'));
