# Antigravity ACP adapter prototype

Runs an ACP peer as a local child process (`@otk/harness-local`). Set `binary`
to select the executable; the default is `agy`. Each instance gets a private
profile under the `home` setting (default `cwd`). A wedged cancellation retires
the peer and its callback approvals. Provider authentication and process
connectivity are reported separately.

While OTK asks to wait, the adapter reads no output of the peer, unless a call
needs an answer: answers share the pipe with updates, so it then reads on and
queues the updates in order.

Prompts are text only and sent one at a time; other parts and delivery modes are
refused.

The stdio conformance fixture is an independent child process and also tests
stray sign-in banners. The live tests take the verified Antigravity 1.5.25
executable from `OTK_TEST_PROTO_ACP` and use a private profile. They verify the
ACP v1 handshake and that native `-32000` updates auth to `unauthenticated`
without disconnecting.
