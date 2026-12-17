# @otk/target-digitalocean

DigitalOcean VPS static droplet and ephemeral droplet-pool compute target
provider implementing `@otk/target-contract` with host secret-reference API
token custody, cloud-init Ed25519 host-key injection (zero internet TOFU),
public/VPC IPv4 selection, `otk-inst-*`/`otk-install-*` orphan reconciliation,
exact-ID HTTP 404 destroy verification, and hardened `@otk/target-ssh-core`
execution.
