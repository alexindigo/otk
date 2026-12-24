# Offline OTK reference migrations

Stop OTK before running any of these commands. If installed as a user service,
run `systemctl --user stop otk.service`. Use the configured OTK state path, not
the configuration directory. Current OTK and the tools share the state's
exclusive lock; older OTK releases do not hold it and must be stopped
explicitly.

```sh
otk migrate opencode-v1-legacy-ids --state /path/to/otk-state
otk migrate opencode-v1-to-v2 --state /path/to/otk-state --opencode-db /path/to/opencode.db
```

Use the legacy-ID tool for bare IDs from beta.1. Use the V1-to-V2 tool after
OpenCode has migrated its native database to V2. It reads the supplied native
database without changing it. Check the reported project roots to confirm it is
the intended database. Unproven V1 IDs keep their original references.

Each reference migration previews by default. It reports distinct candidate and
rewritten IDs, examples, and rejected collisions. The V2 command also reports
proven and unproven candidates. Run the same command with `--apply` to write
changes.

Each run backs up `otk.db` and any WAL/SHM files as a set in a private
`backups/<timestamp>-<tool>/` under the selected state directory and prints the
path. A preview opens a temporary copy of that set, not the original database.
An applied migration records the same marker as older OTK releases. If that
marker is already present, the reference rewrite is a no-op.

## Compact a database

```sh
otk migrate compact-database --state /path/to/otk-state
otk migrate compact-database --state /path/to/otk-state --database readers/<name>/otk.db
```

Databases created by older OTK releases never give freed space back to the
filesystem. This command rewrites one of them without its free pages and in the
format that OTK can shrink while it runs. Without `--database` it takes
`otk.db`; the path is relative to the state directory and must stay inside it.

The preview reports the size, the free pages and the disk space needed. With
`--apply` the command:

1. refuses a database that is in use, also by an OTK release without the lock,
   and one with virtual tables, generated columns or statistics tables, which it
   can't copy;
2. requires free disk space for a full copy and its log plus 64 MiB;
3. copies every row to `<database>.compacting` and checks its integrity, schema,
   and the count and checksum of the stored bytes of every table;
4. keeps the original as `<database>.pre-compact` and gives the copy its name,
   with the same owner and mode.

It stops with the original in place if a check fails or if a `-wal`, `-shm` or
`-journal` file appears beside the database. SQLite would apply such a file to
the database: find out where it came from before starting OTK. After an
interruption, run the command again with `--apply`. It never removes a kept
original and refuses to run while there is one. The command prints how to go
back to it; everything written after the compaction is then lost. Remove the
kept original once OTK works with the new file.
