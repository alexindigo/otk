# @otk/target-adb

Android target provider and per-container ADB smart-socket proxy. Depends only
on the target contract. Composition supplies live scoped grants and change
notifications. Containers never receive USB devices or the unfiltered ADB
socket.

Every host request is allowlisted and serial-qualified. Inventory and tracking
frames are filtered again at delivery. Grant changes close already-selected
transports, including idle shell/sync streams, and refresh inventory
subscribers. The first device-service frame remains gated after transport
selection so a second host command cannot bypass policy. Distinct configured ADB
servers are isolated; ambiguous duplicate serials fail closed.

Legacy transport selection and modern `host:tport:serial:*` share the same
authorization boundary; the modern handshake relays its eight raw transport-ID
bytes. Ambiguous any/USB selection, transport-ID selection, local selection and
daemon controls fail closed.

Host port forwarding, its inventory/removal commands and reverse forwarding are
disabled. The broker creates no host TCP listeners and never mutates the shared
daemon's forwarding table. Both native and fallback CLI routes reject `forward`
and `reverse` before delegation or socket access. Granted direct device services
(`shell`, `exec`, `sync`, `abb`, `tcp:<port>`, `jdwp:<pid>`, etc.) remain
supported over the container's private `adb.sock`. A container can relay those
streams inside its own network namespace when it needs a local port.

Provider exec uses a nonce exit trailer and bounded pipe reads. Sync accepts
regular files/directories and safe PAX metadata only, rejecting links and
special files before extraction into a workspace-local staging directory. Pull
uses the contract's base64 data/end events and streaming SHA-256. Paths are
checked lexically and through on-device realpath before access. The Android
workspace defaults to `/data/local/tmp/otk-work`; Linux `/tmp` is never
accepted.

Sync uses `adb shell -T`, not `exec-in`, so stdin EOF is not mistaken for
completed remote publication. Pull retains `exec-out` but validates a nonce
completion trailer before its final data/end events; trailer bytes are never
emitted or hashed.
