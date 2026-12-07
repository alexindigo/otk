# @otk/signing

Git SSHSIG validation, local SSH agent framing, and verification of SSH
signatures. This library does not discover sockets or expose a signing endpoint.
Its consumers are responsible for volunteering keys and authorizing requests.

OTK's holder uses this package to check the full SSHSIG preimage and permit only
the `git` namespace. The requester verifies the result against the selected
public key. Neither the broker nor a peer transports a private key or gives a
container access to the original agent. A refusal or an unavailable holder is an
error, never a reason to switch keys. The package does not authenticate peers.

For the user-facing setup, trust boundary, host opt-in and migration from a
1Password tunnel, see
[Sign Git commits with OTK](../../README.md#sign-git-commits-with-otk).
