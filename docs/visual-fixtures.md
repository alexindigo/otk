# Canonical visual fixture inventory

Every frame starts its own `visualCanonScenario` through `visual/fixtures.ts`.
All profiles seed fixed session timestamps and activity (one working project),
the parent and helper transcripts, the parent's task, Dark theme and disabled
animations. Each drive sets its layout before navigating, uses a fresh browser
context with a fixed clock, and waits for the real `sessions.seen` save on a
conversation view. The normal screenshot check compares the whole frame, even
outside named regions, so an omitted seed can fail in an otherwise green run.

Declare intentional paint by frame and region in the feature's single visual
intent. To add or widen a region in an existing frame, put the same rectangles
in the intent and `scenes.json`, then regenerate its baseline and diff. If a
check finds pixels outside the declaration, use the frame, region, diff and
pixel coordinates to fix the cause and rerun. See
[Canonical visual check](testing.md#canonical-visual-check).

## Canonical (`canonical.spec.ts`)

The parent and child below refer to `tstv1-otk` and `tstv1-canonical-child`.
Opening the parent crumb writes an Open mark; merely viewing a URL does not
substitute for that mark. A visit for an untracked project is not inferred from
a URL view. The Studio catalog is released before each drive except the picker,
which demands it itself.

| #  | Scene                      | Local state and drive                                                                                                                                                   |
| -- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1  | `composer-idle`            | View the idle parent with its normal composer.                                                                                                                          |
| 2  | `composer-steer`           | View the parent, start a held run and enter the steering draft.                                                                                                         |
| 3  | `model-picker`             | View the parent, open the picker with the catalog held, then wait for the demand and the choices.                                                                       |
| 4  | `task-crumbs`              | Mark the parent Open and view the child. At 600 px, set the narrow sidebar width to exercise crumb overflow.                                                            |
| 5  | `sidebar`                  | View parent then child and open Sessions; mark the parent Open at 1280 px. Use the full-width Sessions panel at 600 px.                                                 |
| 6  | `toast-update`             | Build parent/child/parent history, then change the build ID on the next real welcome.                                                                                   |
| 7  | `question-dock`            | Mark the parent Open, view the child and freeze its question without joining.                                                                                           |
| 8  | `settings-rows`            | Build child/parent history with no forward entry, then open Appearance settings.                                                                                        |
| 9  | `task-crumbs-opened`       | Mark parent and child Open, then return to the parent with the helper still Open.                                                                                       |
| 10 | `question-hidden`          | Mark the parent Open, join the child, freeze its question and hide the dock.                                                                                            |
| 11 | `question-composer-answer` | Mark the parent Open, join the child and freeze the question with its custom input.                                                                                     |
| 12 | `question-answered`        | Mark the parent Open, join the child, freeze and answer its question, and reload the retained answer and continuation.                                                  |
| 13 | `recovered-retry`          | Track and visit the project, mark the parent Open, and view the child's seeded failed-then-successful retry transcript.                                                 |
| 14 | `run-failed`               | Mark the parent Open and view the child with its seeded partial reply and terminal failure. At 1280 px, track and visit the project so its visible sidebar shows `now`. |
| 15 | `question-answered-native` | Read the retained answer through the native V2 adapter; verify its Work log details and collapse the panel before capture.                                              |
| 16 | `completion-mention`       | Use the completion profile's agent and command sources; enter `@` in the parent composer and wait for the mention results.                                              |
| 17 | `completion-slash`         | Use the same completion profile; enter `/` and wait for the command results.                                                                                            |
| 18 | `composer-shield-held`     | Open the parent and hold its real Auto-accept request before server settlement. At 1280 px, seed the sidebar project visit.                                             |
| 19 | `display-dialog`           | Open the parent's app context menu, choose Display preferences, and wait for the modal's published preference values.                                                   |
| 20 | `transcript-compaction`    | Seed the child's retained V2 compaction between two turns, mark the parent Open, join the child, and expand the summary for capture at both widths.                     |

The held settings scenes use this canonical profile too.
`settings-program-auto-held` holds Auto group, `settings-templates-held` holds a
path template save, and `project-inactive-held` holds Mark inactive for a quiet
project in the sidebar.

`composer-stop-held` opens the running parent and clicks its Stop button. The
real `session.abort` request is held before it reaches the server. The capture
requires the actual parent target, the pending button, and the still-running
reply. It uses the existing toolbar bounds and seeds the visible project visit
at 1280 px.

The `cta-*` scenes open the actual primary-action surfaces. The coverage
declaration identifies the action shown in each frame. Authentication uses
isolated sidecars with test-only settings; the provider dialogs use the public
provider capability. The terminal command is staged, not executed. The CTA
region is confined to the action button and its focus outline; the rest of the
frame remains checked.

The `display-dialog` and `image-dialog` region maps cover the frame and shadow
at both the original top alignment and the centered position. Where the dialog
shadow overlaps the crumbs or right panel, the dialog owns those pixels.

`sidebar-worktrees` seeds three sibling checkouts with long, shared names and
opens their project disclosure in the wide and narrow sidebar.

## Desktop (`desktop.ts`)

`settings-program-execution-held` chooses Host for Release engineering and
`settings-project-execution-held` changes the project to Same as program. Both
hold the exact execution write before it reaches the server. The wide program
capture also covers the signing controls on the visible Design tools row; the
narrow capture shows only the Release engineering signing controls.
`cta-save-execution` separately checks the enabled Save execution button and the
Signing section below it.

`settings-template-changes` publishes the pending `+ mount ~/Sources` diff for
the running Release engineering profile and captures the explicit restart action
at 1280 and 600 px without starting or changing a container.

The provider and project Settings CTA scenes bound the vertical scrollbar thumb
separately from their controls. The Add server scene also bounds the scrolled
content separately from the thumb and the original button position.

The desktop profile starts with a tracked review project and fixed visit clock,
a prior approved permission, the `Release review` task, a discovered nightly
session, programs and the review transcript with usage and image records. Most
drives release the model catalog before opening the review conversation. The
draft drive fills the composer and attaches `release-mockup.png`; requesting
this draft or opening the panel is local to the listed scene.

| #  | Scene                  | Local state and drive                                                                                                                                  |
| -- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1  | `composer-model`       | Open review while the catalog is held, exercise attachment admission and open the model menu; release the catalog and wait for usage and models.       |
| 2  | `composer-agent`       | Open review with its catalog and select the agent menu.                                                                                                |
| 3  | `composer-variant`     | Open review with its catalog and select the variant menu.                                                                                              |
| 4  | `composer-draft`       | Open review and enter the draft with its attachment.                                                                                                   |
| 5  | `transcript-reply`     | Enter the draft and show the retained completed reply, usage, work-log affordance and image with the sidebar.                                          |
| 6  | `terminal-dock`        | Enter the draft, open the real Bash PTY and print a fixed title, output and prompt without starting foreground work.                                   |
| 7  | `panel-sessions`       | Enter the draft, open Sessions and wait for both the review task tree and discovered nightly session.                                                  |
| 8  | `panel-timeline`       | Enter the draft, open the panel and select Timeline for the retained review prompt.                                                                    |
| 9  | `panel-work-collapsed` | Enter the draft, open Work log with the release command collapsed.                                                                                     |
| 10 | `panel-work-expanded`  | Enter the draft, open Work log and expand the release command to show its output.                                                                      |
| 11 | `panel-images-yours`   | Enter the draft and open Images with the attached image selected by source.                                                                            |
| 12 | `panel-images-agent`   | Enter the draft and open Images with the agent image selected by source.                                                                               |
| 13 | `image-dialog`         | Use the same agent-image drive and open the original in the dialog.                                                                                    |
| 14 | `permission-dock`      | Freeze a pending release permission, then open the review.                                                                                             |
| 15 | `permission-hidden`    | Add the second native Discovered session, freeze a pending release permission, open the review and hide the dock.                                      |
| 16 | `panel-activity`       | Open review, then Activity, with the retained approved permission.                                                                                     |
| 17 | `transcript-running`   | Add a running follow-up to review and reload with the run visible.                                                                                     |
| 18 | `transcript-error`     | Start the follow-up, publish its failure, and reload after the reply settles.                                                                          |
| 19 | `settings-programs`    | Fail the follow-up, open Settings and scroll to Programs.                                                                                              |
| 20 | `settings-execution`   | Fail the follow-up, visit the project, seed a second discovered session and configure project Host over program Container, then open project settings. |
| 21 | `form-dock`            | Prepare the same execution backdrop as `settings-execution`, then publish the form and reload.                                                         |
| 22 | `discovered-working`   | Hold the discovered nightly session working while the `Release review` task is selected. Capture the task strip at both widths.                        |
