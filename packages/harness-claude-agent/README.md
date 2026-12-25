# @otk/harness-claude-agent

Claude Code adapter for the OTK adapter contract, built on the official Claude
Agent SDK. The SDK runs inside OTK and starts the `claude` installed in the
container through the place's piped process facet, so nothing else has to be
installed there.

The SDK is loaded on first use. The child gets the container's environment plus
what the SDK sets for it; OTK's own environment never reaches it.

This package is not registered in production yet.

`tests/real-claude.ts` runs the adapter against a real `claude` and a scripted
model server. It needs no login and is started by path, because CI has no
`claude`.
