# OTK - read this first

Before any work in this repository (any checkout or worktree), read `AXIOMS.md`
in full. It is the user's own statement of how OTK must behave. Only the user
adds or changes axioms.

Project rules that also apply here:

- Every commit's screenshots are compared with the committed baselines by the
  pre-commit hook; an expected change may appear only in its declared regions
  (decisions D99, D100).
- The user's decisions (the D-numbers in plans and commits) live in the user's
  decision log. When an axiom and a decision seem to conflict, stop and ask.
