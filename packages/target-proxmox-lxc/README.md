# @otk/target-proxmox-lxc

Proxmox VE LXC compute target and ephemeral template-clone pool provider
implementing `@otk/target-contract` with separated management (`ssh` or `api`
with pinned TLS certificate SHA-256 fingerprint) and guest (`pct-exec` or
hardened `@otk/target-ssh-core` `ssh`) transports.

Reserve a CTID range exclusively for each pool. Proxmox stop and delete take a
CTID without an ownership precondition, so other Proxmox writers must not
replace containers in that range during pool operations.
