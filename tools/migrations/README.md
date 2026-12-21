# Offline OTK reference migrations

Stop OTK before running either command. If installed as a user service, run
`systemctl --user stop otk.service`. Use the configured OTK state path, not the
configuration directory. Current OTK and the tools share the state's exclusive
lock; older OTK releases do not hold it and must be stopped explicitly.

```sh
otk migrate opencode-v1-legacy-ids --state /path/to/otk-state
otk migrate opencode-v1-to-v2 --state /path/to/otk-state --opencode-db /path/to/opencode.db
```

Use the legacy-ID tool for bare IDs from beta.1. Use the V1-to-V2 tool after
OpenCode has migrated its native database to V2. It reads the supplied native
database without changing it. Check the reported project roots to confirm it is
the intended database. Unproven V1 IDs keep their original references.

Each command previews by default. It reports distinct candidate and rewritten
IDs, examples, and rejected collisions. The V2 command also reports proven and
unproven candidates. Run the same command with `--apply` to write changes.

Each run backs up `otk.db` and any WAL/SHM files as a set in a private
`backups/<timestamp>-<tool>/` under the selected state directory and prints the
path. A preview opens a temporary copy of that set, not the original database.
An applied migration records the same marker as older OTK releases. If that
marker is already present, the reference rewrite is a no-op.
