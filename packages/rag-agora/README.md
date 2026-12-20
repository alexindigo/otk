# @otk/rag-agora

Read-only HTTP adapter for Agora RAG. Pass an HTTP(S) base URL to
`new AgoraRagAdapter({ baseUrl })`. `status()` probes the indexed service on
demand. The adapter supports grouped search, inline readers and nonstreaming
Ask; it does not support project-scoped queries.
