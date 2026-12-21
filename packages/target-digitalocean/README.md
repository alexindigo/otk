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
of listed droplets.
