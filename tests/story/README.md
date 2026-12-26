# Stories

A story drives OTK's real logic through a scripted sequence of steps, without a
browser, a native binary or test preparation, and checks what happened. Stories
run in the fast lane: `deno task test:fast` (see `docs/testing.md`).

## What goes where

| # | Question the test answers                                                                             | Layer                                 |
| - | ----------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 1 | Logic: state, ordering, identity, dedup, requests sent, persistence, reconnect, derivation, selection | Story (`tests/story/`) or a unit test |
| 2 | What the browser does: layout, geometry, focus, keyboard, scrolling, visuals, real browser APIs       | Browser test (`tests/browser/`)       |
| 3 | What the native harness does: its process, HTTP/database behavior and real outcomes                   | Native test (`tests/integration/`)    |

A unit test checks one function or owner. A story checks a journey across owners
(for example: send, switch session, reconnect, reload) through their real
boundaries, with the outside world scripted. If a browser test asserts logic of
row 1, that assertion belongs in a story; the browser test keeps what only a
browser can show.

## Writing a story

- Name the file `<journey>.story.ts` (or `*_test.ts` for kit self-tests); put it
  under `tests/story/<area>/`. Every file under `tests/story/` runs in the fast
  lane. Run one story by its path: `deno test <directory>` skips `.story.ts`.
- Script the outside world; never sleep or wait for wall-clock time. Advance
  time explicitly.
- Assert outcomes the user depends on (destination, records, requests sent and
  their identity and count), not implementation details.
- A story must pass with no `prepare:test`, no native binary, no browser and no
  network beyond loopback, like everything in the fast lane.
