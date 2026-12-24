# @otk/adapter

Experimental adapter contract and reference implementation. An adapter owns its
native transport, history and process lifetime; this package says only what an
adapter reports, never how it runs its harness.

Create one start scope per instance and spread its `channels` into the context
for `create()`. Each start binds the sink and the hook channel to the start's
token and restarts the sequence; revoke the start after `stop()` or the forced
deadline, and call `beginStop()` before `stop()`. Feed all envelopes from a
start to the reducer in sequence. Cold history is for reading; a live transcript
begins at a reset. Revisions for parts in a reset start at zero.

The scope hands events to its consumer one at a time, in order; a consumer that
returns a promise is waited for. From 256 unconsumed events on (`highWaterMark`)
`emit()` returns a `ready` promise that resolves below half of that. The adapter
awaits it before it reads more from its harness, but still answers calls. No
accepted event is dropped; a start that reaches eight times the mark is revoked
with a `protocol` error, which its `signal` carries as the reason.

Give the scope a hook host to let OTK decide hooks. An adapter asks it only for
what `hooks.configure()` subscribed to, and only as its manifest allows. A
question always settles: once the start stops or is revoked, the adapter cancels
or the policy's time is over, `invoke()` rejects with effect `none` and the
adapter follows `onError`. `CoreHookName` lists the payload keys of each hook.

A pull result says in `asOf` which sequence it is current to. Apply it to the
reducer with the start token and the arguments it was made with: whatever
changed later stays, and only a complete list removes what it leaves out. A
pending request it leaves out stays visible as resolved by `lost`.

The conformance driver supplies native test controls separately from the
adapter, including settings that make `check()` report a missing or unidentified
executable. Scenarios verify public results and events and report the evidence
source and any skipped or failed checks.
