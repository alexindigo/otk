# @otk/rag-contract

Dependency-free contract for searching indexed sessions and knowledge sources,
reading a result, and optionally asking a grounded question. Reader references
and pagination cursors are opaque outside the adapter that issued them.

An adapter may report a native session identity. The caller checks local
ownership before attaching a navigable session.
