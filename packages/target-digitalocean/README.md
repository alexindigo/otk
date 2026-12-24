# @otk/target-digitalocean

DigitalOcean VPS static droplet and ephemeral droplet-pool compute target
provider implementing `@otk/target-contract` with host secret-reference API
token custody, cloud-init Ed25519 host-key injection (zero internet TOFU),
public/VPC IPv4 selection, `otk-inst-*`/`otk-install-*` orphan reconciliation,
exact-ID HTTP 404 destroy verification, and hardened `@otk/target-ssh-core`
execution.

Pool images must support cloud-init's `bootcmd`, `ssh` and `runcmd` modules and
have `iptables` and `curl` available. For a non-root login (default `tester`),
OTK creates the account if needed and authorizes the public keys selected by
`sshKeyIds` before preparing the workspace. Custom images can preconfigure the
account and add their own cloud-init commands.

OTK installs an outbound rule on every boot to keep unprivileged processes from
reading DigitalOcean metadata, which contains the bootstrap host key in user
data. Custom images and cloud-init commands are trusted to preserve that rule.
Use an unprivileged account without root-equivalent access for workloads that
must be isolated from the host key.

Pool reconciliation needs the API token's `tag:read` scope to confirm ownership
of listed droplets, and `block_storage:read` to discover any orphaned volumes.

To attach a disposable ext4 volume, configure pool defaults or pass
`--volume-size-gb`, `--volume-snapshot` (ID, name prefix, or `latest`), and
optionally `--mount` to `otk-target fork`. The mount defaults to the workspace.
For a non-root SSH login, the image must provide non-interactive sudo for the
volume mount and unmount commands. The source snapshot's region is used when the
pool default is incompatible; an incompatible explicit region is rejected.
Destroy and TTL cleanup also delete the disposable volume.

Enable snapshot list, create, or delete on the pool to grant the corresponding
operation on forks with a mounted volume. Use
`otk-target snapshot <fork-id> create <name> --json` to get the published snapshot
ID. Stop jobs using the mount before creating a snapshot. Snapshot deletion is
limited to `otk-target`-tagged volume snapshots; destroying a fork leaves its
snapshots available for reuse.

The fork request sets the volume size to at least the snapshot minimum.
DigitalOcean documents that its create-volume API can ignore the size on a
snapshot restore; this command does not run a separate resize.
