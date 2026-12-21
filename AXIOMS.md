# OTK - Premises and Axioms

This is the canonical, user-defined statement of the premises OTK is built on.
Read it before working on the project, including in other checkouts and
worktrees. It describes required behavior, not a claim that every current
release already satisfies it.

Add or change axioms only at the user's direction. Future user-defined premises
and axioms belong in this file.

## 1. Nothing running is ever hidden

**Every session that is working, blocked (needs the user), or finished but not
yet seen must be visible without the user having to search for it.**

The user supervises many agents at once. A session that is doing work or waiting
on the user can never be reachable only through a collapsed section, a search, a
filter, a history list or an unopened panel.

### Design and verification implications

- A project's overall status (working, blocked, finished) is always visible in
  the project list. A project with a running, blocked or unseen-finished session
  is not inactive: any such activity brings it out of the collapsed "inactive"
  section.
- Collapsing panels, switching tabs or reloading the page must not hide such a
  session; a layout that does is a defect, not a preference.
- Verification observes the visible outcome (the session's tab or indicator is
  on screen), including after a reload and with side panels collapsed.

_Added 2026-10-14 at the user's direction._

## 2. Waiting is not work

**No job may hold the executing slot while it waits for anything: publication
credit, I/O permission, a lock or other readiness. It yields and re-queues at
its priority. Essential/interactive reads always run between bounded chunks.**

Keep the single SQLite owner, publication credits and cancellation fences.
Waiting lifetimes and acquired I/O permissions are distinct from executing work;
cancellation joins their cleanup before that owner closes.

_Added 2026-10-28 at the user's direction during M2 C7 execution._

## 3. More specific wins over more generic

**When settings, rules or decisions overlap, the more specific one has priority
over the more generic one (for example a session over its project, a project
over a program or global default), unless the user has explicitly decided to
flip that order for a particular case.**

A generic setting is the default; a more specific one is the exception. An
explicit user decision that reverses the order for a named case is recorded as
such and applies only to that case.

User, 2026-11-28: "more specific has priority over more generic, unless
explicitly decided to flip it."

_Added 2026-11-28 at the user's direction (project auto-accept precedence,
2.23)._

## 4. Each element must have a meaning

**Every element on screen must have a meaning.** An element that tells the user
nothing doesn't belong there.

User, 2026-11-29: "Each element must have a meaning." The example given: the
"OTK was updated" card showed a dot grid that means nothing in that card.

_Added 2026-11-29 at the user's direction (2.189)._

## 5. The user's input is never lost

**Typed text, prompts being sent or queued, answers and attachments survive
reload, restart and navigation. Nothing the user wrote is discarded without
asking.** A prompt is one record that lives where its state says (a draft in the
composer, anything else as its message), and unsaved state is kept in the
browser until the server has it.

User, 2026-12-02: "queued prompt must never disappear on refresh, why I even
have to say that?" (decisions D108, D116, D117)

## 6. Every interaction is instant

**Interaction -> state update -> render -> optional follow-up. A click or key
shows its result, or an honest unsettled state, at once; the server only
confirms, corrects or adds.** Nothing waits for the server before the screen
changes.

User, 2026-12-01: "interaction -> state update -> state change -> render to make
latest state visible, optionally trigger follow up events if needed." User,
2026-12-02: "user interaction feedback should be always instant, even for async
actions." (decisions D97, D98, D112, D114)

## 7. One source of truth per fact

**Every lamp, count, row and label is derived from the same single state, so two
parts of the screen can never disagree.**

User, 2026-11-27: "All lamps and visible rows COME FROM THE STATE!!! and it
should be single state, so there is no chance for discrepancy." (decision D105)

## 8. One component per kind of element

**Each kind of element (row, tab, pill, button, notice) has one reusable
template. Views receive data and send callbacks to their coordinator; they own
no data. A control never moves, hides or breaks another, and sizes follow their
content.** A second template needs the user's explicit approval.

User, 2026-12-02: "single source of truth for data, and reusable
component-templates for UI elements." (decisions D102, D105, D107)

## 9. What the user opened, only the user closes

**A session or panel the user opened stays open across reloads, restarts and
updates until the user closes it.**

User, 2026-11-28: "There should be symmetry, if user opened, user would close."
(decisions D76, D91, D101, D103)

## 10. Loading, empty and failed are different states

**Each is shown honestly: never a blank, never a false "empty" while still
loading, never an endless "loading" after a failure.** Retry repeats exactly
what failed.

User, 2026-11-27: "to put 'loading hero' I meant it, not just sad tiny text
saying 'loading'." (decision D98)

## 11. Functionality first, key bindings later

**No functionality is sacrificed for a key binding.** A shortcut is a
convenience on top of working behavior; when the two conflict, the behavior wins
and the binding adapts.

User, 2026-12-02: "proper functionality goes first, key bindings later. No
functionality should be sacrificed for keybindings." (decision D120)

_2026-11-28: the "phantom tab" bullet was removed from AXIOM 1 at the user's
direction ("phantom tab ... is too specific to be an AXIOM"); how a task-less
session is shown is a design decision (decision 92, Discovered tab), not an
axiom._
