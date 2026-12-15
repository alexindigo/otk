# @otk/harness-antigravity-acp

Antigravity CLI adapter for the OTK adapter contract. It uses ACP v1 over
newline-delimited JSON-RPC. The adapter launches through the place's piped
process facet with the same private profile as Settings > Providers. ACP
authentication errors reject the affected operation without changing transport
readiness. This adapter is not registered in production yet.

History is read from the native agent by isolated ACP replay; it is not stored
by the adapter. The live process resumes native sessions without replay when the
peer advertises session resume. Client-side filesystem and terminal tools are
not advertised.
