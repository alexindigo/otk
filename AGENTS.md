# OTK - read this first

Before any work in this repository (any checkout or worktree), read `AXIOMS.md`
in full. It is the user's own statement of how OTK must behave. Only the user
adds or changes axioms.

Project rules that also apply here:

- Commit: staged formatting, lint and state lint in rootless Podman.
- PR: the `gate` workflow decides merges.
- Nightly: full-house browser, integration, scale, theme and screenshot runs.
- The user's decisions (the D-numbers in plans and commits) live in the user's
  decision log. When an axiom and a decision seem to conflict, stop and ask.
