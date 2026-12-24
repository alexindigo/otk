# @otk/adapter

Experimental adapter contract and reference implementation. An adapter owns its
native transport, history and process lifetime; this package says only what an
adapter reports, never how it runs its harness.

Create one start scope per instance and pass its sink to `create()`. Each start
binds that sink to the start's token and restarts its sequence; revoke the start
after `stop()` or the forced deadline, and call `beginStop()` before `stop()`.
Feed all envelopes from a start to the reducer in sequence. Cold history is for
reading; a live transcript begins at a reset. Revisions for parts in a reset
start at zero.

The scope hands events to its consumer one at a time, in order; a consumer that
returns a promise is waited for. From 256 unconsumed events on (`highWaterMark`)
`emit()` returns a `ready` promise that resolves below half of that. The adapter
awaits it before it reads more from its harness, but still answers calls. No
accepted event is dropped; a start that reaches eight times the mark is revoked
with a `protocol` error, which its `signal` carries as the reason.

A pull result says in `asOf` which sequence it is current to. Apply it to the
reducer with the start token and the arguments it was made with: whatever
changed later stays, and only a complete list removes what it leaves out. A
pending request it leaves out stays visible as resolved by `lost`.

The conformance driver supplies native test controls separately from the
adapter, including settings that make `check()` report a missing or unidentified
executable. Scenarios verify public results and events and report the evidence
source and any skipped or failed checks.
