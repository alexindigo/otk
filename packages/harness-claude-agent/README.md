# @otk/harness-claude-agent

Claude Code adapter for the OTK adapter contract, built on the official Claude
Agent SDK. The SDK runs inside OTK and starts the `claude` installed in the
container through the place's piped process facet, so nothing else has to be
installed there.

The SDK is loaded on first use. The child gets the container's environment plus
what the SDK sets for it; OTK's own environment never reaches it.

Sessions and history come from Claude Code's own files, read with short
`python3` commands in the container and interpreted by the SDK's session
functions. Reading never starts `claude`. Lists read a bounded part of each
file: a title set far from both ends of a large file is only seen once the file
has grown while OTK was watching it.

The first prompt of a session starts `claude`, and the process stays for the
next prompt until the session is released, idle and without background work.
Live output and stored history go through the same mapping and give the same
message and part IDs. A prompt's ID in the transcript follows from OTK's own
correlation, so an uncertain send is looked up there and never repeated. Model
and effort come from the user's choice; everything else, the permission mode
included, from Claude Code's own settings.

Approvals and questions live only as long as the process that asked. An ask that
needs a person, a session grant and a plan have option kinds of their own, so
OTK never takes them automatically.

Rename, remove and fork go through the SDK's session functions; compacting sends
`/compact`. A session is never removed under a running process: a working one is
refused, an idle one is ended first. A subagent is a session under the call that
started it, read-only, shown from its own file. A turn's cost is the difference
between two running totals and is shown on its last reply; the first turn after
a restart has no known start and shows none. A missing sign-in is a problem of
an instance that stays connected.

Prompt recall searches each session from its end, inside the container, and
sends only the prompts: at most 50, from at most 64 sessions and 8 MiB of each.
Attached data stays there until it is asked for.

This package is not registered in production yet.

## Tests

`tests/*_test.ts` run everywhere and never load the SDK, which needs the
`--allow-sys=homedir` permission OTK's test lanes do not have. CI therefore does
not cover these scripts, which are started by path. They use the real SDK and
the real `claude` with a scripted model server, and need no login:

- `tests/real-claude.ts`: the process bridge and the child's environment.
- `tests/real-history.ts`: sessions of the plain CLI, and that a bounded list
  equals a full read.
- `tests/real-live.ts`: turns, steer, stop, background work, models, and that
  live and stored conversations are equal.
- `tests/real-requests.ts`: approvals, session grants, questions and plans.
- `tests/real-actions.ts`: rename, fork, remove, compact, subagents, cost and a
  missing sign-in.
- `tests/real-recall.ts`: earlier prompts and their attachments.
