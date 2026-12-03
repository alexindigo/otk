// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../components/tooltip.ts";
import { createUniqueId, For, Show } from "solid-js";
import type {
  ExecutionEditor,
  ProjectEditor,
  ProjectSettingConflict,
} from "@otk/client";
import type { ProjectSettingField as ProjectEditField } from "@otk/client";
import { SettingsToggle } from "../components/PreferenceControls.tsx";
import type { DialogProps, DialogRegistry } from "../registries/shell.ts";
import Form, { FormInput, FormTextarea } from "../components/Form.tsx";
import { nativeFilePicker } from "../components/native-attributes.ts";
import { ProjectAvatar } from "../components/ProjectChip.tsx";
import { selection } from "../components/selection.ts";
import SelectionContent from "../components/SelectionContent.tsx";
import FeedbackStatus from "../components/FeedbackStatus.tsx";
import "./project-settings.css" with { type: "text" };
import { retainForReload } from "../state/reload.tsx";
import ActionButton from "../components/ActionButton.tsx";
import ScrollRegion from "../components/ScrollRegion.tsx";
import ExecutionList, { ExecutionRow } from "../components/ExecutionList.tsx";
import {
  ExecutionButton,
  executionLabel,
  ExecutionPicker,
  ProfileStatus,
} from "./execution-cells.tsx";
import {
  ownedAction,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";

export interface ProjectSettingsInput {
  key?: string;
  name: string;
  editor?: ProjectEditor;
  execution?: ExecutionEditor;
  openPrograms?(): void;
}
export function registerProjectSettings(dialogs: DialogRegistry): void {
  dialogs.register<ProjectSettingsInput>({
    id: "project-settings",
    size: "editor",
    title: (input) =>
      `Project settings: ${input.editor?.state.values.name || input.name}`,
    dismiss: (input, close) => {
      if (input.editor?.dismiss() ?? true) close();
    },
    ended: (input) => input.editor?.dispose(),
    component: ProjectSettingsPage,
  });
}
function UpdatedProjectValue(props: {
  field: ProjectEditField;
  label: string;
  value: string;
  editor: ProjectEditor;
}) {
  const color = () =>
    props.editor.state.colors.find((item) => item.value === props.value);
  if (props.field === "icon") {
    return (
      <div class="otk-control-row" aria-label={props.label}>
        <ProjectAvatar
          size="control"
          name={props.editor.state.values.name}
          icon={props.value || undefined}
        />
        <span>{props.value ? props.label : "No uploaded image"}</span>
      </div>
    );
  }
  if (props.field === "color") {
    return (
      <div class="otk-control-row" aria-label={props.label}>
        <Show when={color()}>
          {(item) => (
            <span
              class="otk-project-color-swatch"
              style={{ "--project-swatch": item().color }}
            />
          )}
        </Show>
        <span>{color()?.label ?? (props.value || "Default")}</span>
      </div>
    );
  }
  if (props.field === "startScript") {
    return (
      <FormTextarea
        name="updatedScript"
        aria-label={props.label}
        class="otk-path"
        rows={3}
        readonly
        value={props.value}
      />
    );
  }
  return (
    <FormInput
      name="updatedName"
      aria-label={props.label}
      readonly
      value={props.value}
    />
  );
}

function ConflictReview(props: {
  editor: ProjectEditor;
  field: ProjectEditField;
  label: string;
  conflict: ProjectSettingConflict;
  id: string;
}) {
  const useUpdated = props.editor.reviewAction(props.field, "updated");
  const keepEdit = props.editor.reviewAction(props.field, "keep");
  const restore = props.editor.reviewAction(props.field, "restore");
  return (
    <section class="otk-project-conflict" aria-labelledby={props.id}>
      <strong id={props.id}>
        {props.conflict.supported ? "Changed elsewhere" : "No longer writable"}
      </strong>
      <Show when={props.conflict.supported}>
        <span class="otk-control-label">Updated value</span>
        <UpdatedProjectValue
          field={props.field}
          label={`Updated ${props.label}`}
          editor={props.editor}
          value={props.conflict.updated}
        />
      </Show>
      <Show when={props.conflict.observed !== undefined}>
        <span class="otk-control-label">Outside value seen during save</span>
        <UpdatedProjectValue
          field={props.field}
          label={`Outside ${props.label}`}
          editor={props.editor}
          value={props.conflict.observed!}
        />
      </Show>
      <div class="otk-control-row">
        <ActionButton action={useUpdated}>
          {props.conflict.supported ? "Use updated value" : "Discard this edit"}
        </ActionButton>
        <Show when={props.conflict.supported}>
          <ActionButton action={keepEdit}>
            Keep my edit
          </ActionButton>
          <Show when={props.conflict.observed !== undefined}>
            <ActionButton action={restore}>
              Draft outside value
            </ActionButton>
          </Show>
        </Show>
      </div>
    </section>
  );
}

function ProjectExecutionSlot(props: DialogProps<ProjectSettingsInput>) {
  return (
    <Show when={props.input.execution}>
      {(editor) => (
        <ProjectExecution
          editor={editor()}
          openPrograms={() => {
            props.close();
            props.input.openPrograms?.();
          }}
        />
      )}
    </Show>
  );
}

function ProjectSettingsPage(props: DialogProps<ProjectSettingsInput>) {
  return (
    <section class="otk-native-project-settings" aria-label="Project settings">
      <Show
        when={props.input.editor}
        fallback={
          <>
            <p>
              This server can't edit the project's name, icon or startup script.
              Execution still applies.
            </p>
            <ProjectExecutionSlot {...props} />
          </>
        }
      >
        {(editor) => <NativeProjectSettings {...props} editor={editor()} />}
      </Show>
    </section>
  );
}

function ProjectExecution(
  props: { editor: ExecutionEditor; openPrograms(): void },
) {
  const editor = props.editor;
  const { commands } = useCommandPorts();
  const report = useOperationReporter();
  retainForReload(`project-execution:${editor.projectID}`, {
    snapshot: editor.checkpoint,
    restore: editor.restore,
  });
  const save = ownedAction(
    "Save execution",
    function saveExecution(_, { published }) {
      return editor.save(published);
    },
    { enabled: () => editor.canSave },
  );
  const target = () =>
    editor.inherited
      ? executionLabel(editor.inherited.desired, editor.templates)
      : "";
  const programName = () =>
    editor.inherited?.scope.kind === "program"
      ? `Program ${editor.inherited.label}`
      : "Other";
  const effect = () =>
    editor.setting?.mode === "inherit"
      ? "New sessions will follow the program. Running sessions stay."
      : editor.setting?.mode === "host"
      ? "New sessions will start on Host. Running sessions stay."
      : `New sessions will start in the ${editor.name} container. Running sessions stay.`;
  return (
    <section class="otk-project-execution" aria-label="Execution">
      <header>
        <h2>Execution</h2>
        <p>
          Where{" "}
          {editor.name}'s new sessions run. A setting here overrides the
          program.
        </p>
      </header>
      <Show when={editor.setting}>
        {(setting) => (
          <ExecutionList
            label="Execution"
            scopeLabel="Set in"
            showStatus={editor.showStatus}
          >
            <ExecutionRow
              name="This project"
              target={
                <ExecutionPicker
                  setting={setting()}
                  templates={editor.templates}
                  inherit={target()}
                  readonly={!editor.editable}
                  onChange={editor.edit}
                />
              }
              status={
                <Show
                  when={editor.showStatus &&
                    editor.project?.setting.mode === "container"}
                >
                  <ProfileStatus
                    profile={editor.programs.profile(
                      editor.project?.targetProfile,
                    )}
                  />
                </Show>
              }
            />
            <ExecutionRow
              name={programName()}
              inset
              target={
                <>
                  <div class="otk-control-label" title={target()}>
                    {target()}
                  </div>
                  <div class="otk-project-execution-feedback">
                    {editor.project?.setting.mode === "inherit"
                      ? "In effect"
                      : "Overridden by this project"}
                  </div>
                </>
              }
              status={
                <Show when={editor.showStatus}>
                  <ProfileStatus
                    profile={editor.programs.profile(
                      editor.inherited?.targetProfile,
                    )}
                    project={{ id: editor.projectID, name: editor.name }}
                  />
                </Show>
              }
              actions={
                <ExecutionButton
                  label="Programs"
                  help="Open program execution settings"
                  run={props.openPrograms}
                />
              }
            />
          </ExecutionList>
        )}
      </Show>
      <div class="otk-control-row">
        <ActionButton
          class={editor.canSave
            ? "otk-action-compact otk-primary"
            : "otk-action-compact"}
          action={commands.control(save.commandId, undefined, {
            target: { label: editor.name },
            unshown: "The execution setting was not saved.",
            recovery: "Check the published project setting and try again.",
          })}
          onFeedback={(outcome) => report(outcome.feedback)}
        >
          {editor.saving ? "Saving execution..." : "Save execution"}
        </ActionButton>
        <span
          class="otk-project-execution-feedback"
          role="status"
          aria-live="polite"
        >
          <strong class="otk-execution-unsaved" hidden={!editor.dirty}>
            Unsaved.
          </strong>{" "}
          <span>{editor.dirty ? effect() : "Saved"}</span>
        </span>
      </div>
      <Show when={editor.retargeted}>
        <p role="status">
          This folder now belongs to another project. Copy any edits you want to
          keep, then reopen Project settings.
        </p>
      </Show>
    </section>
  );
}

function NativeProjectSettings(
  props: DialogProps<ProjectSettingsInput> & { editor: ProjectEditor },
) {
  const editor = props.editor;
  if (props.input.key) {
    retainForReload(
      `project-settings:${props.input.key}`,
      {
        snapshot: editor.checkpoint,
        restore: editor.restore,
      },
    );
  }
  const formID = createUniqueId();
  const reviewID = (field: ProjectEditField) => `${formID}-${field}-review`;
  const describes = (field: ProjectEditField) =>
    editor.state.conflicts[field] ? reviewID(field) : undefined;
  const has = (field: ProjectEditField) => editor.state.fields.includes(field);
  const review = (field: ProjectEditField, label: string) => (
    <Show when={editor.state.conflicts[field]}>
      {(conflict) => (
        <ConflictReview
          editor={editor}
          field={field}
          label={label}
          conflict={conflict()}
          id={reviewID(field)}
        />
      )}
    </Show>
  );
  const upload = async (file: File | undefined) => {
    if (!file || !file.type.startsWith("image/")) return;
    await editor.image(() =>
      new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      })
    );
  };
  const iconPicker = nativeFilePicker((file) => void upload(file));
  // Keep the review slots stable without putting them ahead of the form.
  const feedback = () => (
    <>
      <section
        class={["otk-project-dismiss", {
          "is-confirming": editor.state.confirming,
        }]}
        aria-label="Unsaved project settings"
        inert={!editor.state.confirming}
      >
        <p>Discard unsaved changes? Any save already sent will finish.</p>
        <div class="otk-control-row">
          <button
            {...tooltip(
              "Unsaved project settings - return to editing without losing changes.",
            )}
            type="button"
            onClick={() => editor.keepEditing()}
          >
            Keep editing
          </button>
          <button
            type="button"
            onClick={() => props.close()}
            {...tooltip(
              "Unsaved project settings - discard these edits and close the dialog.",
            )}
          >
            Discard changes
          </button>
        </div>
      </section>
      <div class="otk-project-availability">
        <ScrollRegion axis="y" aria-label="Project settings review">
          <Show when={editor.state.availability !== "ready"}>
            <p role="status">
              {editor.state.availability === "updating"
                ? "Checking current project settings..."
                : editor.state.availability === "retargeted"
                ? "This folder now belongs to another project. Copy any edits you want to keep, then reopen Project settings."
                : "Current project settings are unavailable. Your edits are kept."}
            </p>
          </Show>
          {review("name", "project name")}
          {review("icon", "project icon")}
          {review("color", "project color")}
          {review("autoAccept", "auto-accept permissions")}
          {review("startScript", "startup script")}
        </ScrollRegion>
      </div>
    </>
  );
  return (
    <>
      <Show when={editor.state.fields.length}>
        <Form
          spacious
          title="Project settings"
          submitLabel="Save changes"
          tooltip="Project settings - save changes for this project."
          pendingLabel={editor.state.reading
            ? "Reading image..."
            : "Saving project settings..."}
          pending={editor.state.pending || editor.state.reading}
          submitDisabled={!editor.state.canSave}
          submitAlign="start"
          submitFailure="feature-owned"
          onSubmit={async () => {
            await editor.save();
          }}
        >
          <Show when={has("name")}>
            <label>
              Project name<FormInput
                name="projectName"
                aria-describedby={describes("name")}
                value={editor.state.values.name}
                onInput={(e) => editor.edit("name", e.currentTarget.value)}
              />
            </label>
          </Show>
          <Show when={has("icon")}>
            <div
              class="otk-project-icon-field"
              role="group"
              aria-label="Icon"
              aria-describedby={describes("icon")}
            >
              <span class="otk-control-label">Icon</span>
              <div class="otk-control-row">
                <ProjectAvatar
                  size="control"
                  name={editor.state.values.name || props.input.name}
                  icon={editor.state.values.icon || (!editor.state.values.color
                    ? editor.state.iconSource
                    : undefined)}
                  color={editor.state.colors.find((item) =>
                    item.value === editor.state.values.color
                  )?.color}
                />
                <button
                  type="button"
                  onClick={iconPicker.open}
                  {...tooltip(
                    "Project icon - choose an image file for this project.",
                  )}
                >
                  Upload image
                </button>
                <input
                  ref={iconPicker.ref}
                  name="projectIcon"
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={iconPicker.change}
                />
                <Show when={editor.state.values.icon}>
                  <button
                    {...tooltip("Project icon - clear the uploaded image.")}
                    type="button"
                    onClick={() => editor.edit("icon", "")}
                  >
                    Remove icon
                  </button>
                </Show>
              </div>
            </div>
          </Show>
          <Show when={has("color")}>
            <fieldset
              class="otk-project-colors"
              aria-label="Color"
              aria-describedby={describes("color")}
            >
              <legend>Color</legend>
              <div class="otk-control-row">
                <button
                  {...tooltip("Project color - use the default color.")}
                  type="button"
                  data-otk-selection="horizontal"
                  {...selection({
                    selected: !editor.state.values.color,
                    kind: "pressed",
                  })}
                  onClick={() => editor.edit("color", "")}
                >
                  <SelectionContent>Default</SelectionContent>
                </button>
                <For each={editor.state.colors} keyed={(color) => color.value}>
                  {(color) => (
                    <button
                      {...tooltip(
                        `Project color - use ${color().label} for this project.`,
                      )}
                      type="button"
                      data-otk-selection="horizontal"
                      {...selection({
                        selected: editor.state.values.color === color().value,
                        kind: "pressed",
                        class: "otk-project-color",
                      })}
                      aria-label={`${color().label} color`}
                      onClick={() => editor.edit("color", color().value)}
                    >
                      <SelectionContent>
                        <span
                          class="otk-project-color-swatch"
                          style={{ "--project-swatch": color().color }}
                        />
                      </SelectionContent>
                    </button>
                  )}
                </For>
              </div>
            </fieldset>
          </Show>
          <Show when={has("autoAccept")}>
            <SettingsToggle
              label="Auto-accept permissions"
              role="switch"
              checked={editor.state.values.autoAccept === "on"}
              tooltip="Auto-accept permissions - allow each pending request once, even with no browser tab open. Native rules and session overrides take priority."
              onChange={(value) =>
                editor.edit("autoAccept", value ? "on" : "off")}
            />
          </Show>
          <Show when={has("startScript")}>
            <label>
              Worktree startup script<FormTextarea
                name="startScript"
                aria-describedby={describes("startScript")}
                class="otk-path"
                rows={5}
                spellcheck={false}
                value={editor.state.values.startScript}
                onInput={(e) =>
                  editor.edit("startScript", e.currentTarget.value)}
              />
            </label>
            <div class="otk-project-startup-hints">
              <p>Runs when a new worktree is created.</p>
              <For each={editor.state.hints} keyed={(hint) => hint.variable}>
                {(hint) => (
                  <p>
                    <code>{hint().variable}</code>: {hint().description}
                  </p>
                )}
              </For>
            </div>
          </Show>
        </Form>
      </Show>
      <Show when={!editor.state.fields.length}>
        <FeedbackStatus
          feedback={{
            kind: "info",
            text: "This server has no writable project settings.",
          }}
        />
      </Show>
      <ProjectExecutionSlot {...props} />
      {feedback()}
    </>
  );
}
