# @otk/target-ssh-core

Hardened, portable OpenSSH execution primitives for OTK compute target providers
implementing `@otk/target-contract`:

- Strict hardened OpenSSH argv (`-F /dev/null`, no forwarding, no control
  multiplexing, no local command, key-only auth with `clearEnv: true`).
- Per-target serialized atomic `known_hosts` management (`KnownHostsStore`) with
  explicit `forget(targetKey)` cleanup.
- Portable base64-wrapped POSIX `/bin/sh` remote supervisor (`set -m` process
  groups, stdin-EOF `TERM -> 3s -> KILL` watchdog, per-job `OTK-EXIT` nonce
  trailer distinguishing exit codes/signals from SSH transport failures).
- Bounded stdout/stderr streaming backpressure (`BoundedAsyncQueue`).
- Staged atomic tar `sync` with `maxBytes` cap and failure/cancel cleanup.
- Streaming SHA-256 verified `pull`.
