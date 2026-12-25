# @otk/harness-codex

Codex adapter for the OTK adapter contract. It drives one `codex app-server`
child per instance over newline-delimited JSON messages, through the place's
piped process facet. That child serves every thread of the instance.

Thread lists and history come from the app server; the adapter never reads
Codex's own files. Sandbox and approval policy come from the user's Codex
configuration and are never overridden. Approvals offer Codex's own decisions;
one that only a person may give has its own option kind, so OTK never answers it
automatically.

Sign-in stays with Codex: run `codex login` in the container.

A running child does not notice that login, so an idle, signed-out child is
replaced when the user connects, starts a session or sends a prompt.

Prompt recall reads the newest threads of a directory, with Codex's compact turn
summaries where they are complete.

This adapter is not registered in production yet.
