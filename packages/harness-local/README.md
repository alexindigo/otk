# @otk/harness-local

Shared kit for adapters that run their harness as a local child process: bounded
process runs, pipes with a graceful TERM-then-KILL close, loopback TCP forwards
and files confined to one private directory. `@otk/adapter` never imports it.

An adapter creates one lifetime per start; every pipe and forward opened through
the lifetime's host closes when the adapter closes that lifetime in `stop()`.
Events leave a start through one outlet, which keeps them in order and holds
them back while OTK asks to wait; readers of the native stream wait for it too.

`decideHook` asks OTK for one hook decision and turns a timeout or a failure
into what the policy's `onError` asks for. `hookErrorDecision` tells beforehand
when a harness cannot honour a policy, so that the adapter can refuse to
subscribe.

Adapters take a host factory as their test seam, so tests can wrap the host to
observe or fault the native transport.
