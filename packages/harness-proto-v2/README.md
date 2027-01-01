# OpenCode V2 adapter prototype

Launches a private OpenCode V2 server as a local child process
(`@otk/harness-local`) and uses only the forwarded HTTP API and event stream.
Set `binary`, `cwd`, and `env` in the instance settings to select the
executable, working directory, and its private provider configuration; `home`
(default `cwd`) names the adapter's private directory. The server chooses a free
loopback port.

While OTK asks to wait, the adapter stops reading the event stream; calls use
their own HTTP requests and go on.

A prompt carries one text and any number of files or images; files are given by
absolute path. The server places attachments after the text and reads their type
from the content. Queued and steered delivery are refused. An abort with
`clearQueued` also cancels prompts other clients queued on the session.

The live test uses the provisioned 2.5.1 executable and a loopback provider. Set
`OTK_TEST_PROTO_V2` to the verified executable to run that test. The native
prompt and interrupt endpoints are `/prompt` and `/interrupt` under the session
resource.
