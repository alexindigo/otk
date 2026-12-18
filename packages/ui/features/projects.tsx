// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../components/tooltip.ts";
import ScrollRegion from "../components/ScrollRegion.tsx";
import "./projects.css" with { type: "text" };
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { createProjectPicker, type ServerResources } from "@otk/client";
import type { DialogProps, DialogRegistry } from "../registries/shell.ts";
import { useShellPorts } from "../shell/context.tsx";
import Form, {
  FormInput,
  FormSelect,
  FormTextarea,
} from "../components/Form.tsx";
import { solidState } from "../state/binding.ts";
import { useCommandPorts } from "../keyboard/context.tsx";
import PreferenceControls, {
  SettingsToggle,
} from "../components/PreferenceControls.tsx";
import { registerProjectSettings } from "./project-settings.tsx";
import { retainForReload } from "../state/reload.tsx";
import { choicePaint, unsettled } from "../components/Unsettled.tsx";

export function registerProjectDialogs(dialogs: DialogRegistry): void {
  registerProjectSettings(dialogs);
  dialogs.register({
    id: "add-project",
    size: "form",
    title: "Add project",
    commandId: "project.add",
    component: AddProject,
  });
}
function AddProject(props: DialogProps) {
  const shell = useShellPorts();
  const { commands, reportOperation } = useCommandPorts();
  const [server, setServer] = createSignal(
    shell.servers().find((s) => s.status === "connected")?.id ?? "local",
  );
  const [path, setPath] = createSignal("");
  props.guard({ dirty: () => !!path() });
  retainForReload("add-project", {
    snapshot: () => ({ server: server(), path: path() }),
    restore(value) {
      const saved = value as { server: string; path: string };
      setServer(saved.server);
      setPath(saved.path);
    },
  });
  const connection = () => {
    const selected = shell.servers().find((s) => s.id === server());
    return {
      sidecarId: server(),
      key: selected?.connectionVersion,
      connected: selected?.status === "connected",
    };
  };
  const picker = createProjectPicker({
    connection,
    reportOperation,
    scan: (id, signal) =>
      shell.connection(id).rpc.call("projects.scan", {}, signal),
    add: (id, directory) =>
      shell.connection(id).rpc.call("projects.add", { directory }),
    open: shell.openProject,
    openSession: (target) => {
      void commands.run("session.open", target);
    },
    close: props.close,
    factory: solidState,
  });
  onCleanup(() => picker.dispose());
  createEffect(connection, (value) => picker.connect(value));
  return (
    <>
      <Form
        title="Project directory"
        submitLabel="Create session"
        tooltip="Project directory - add the directory and create its first session."
        pendingLabel="Creating project session..."
        onSubmit={(data) =>
          picker.add({
            sidecarId: String(data.get("server")),
            directory: String(data.get("directory")),
          })}
      >
        <p class="otk-muted">
          Create the first session to start tracking this project.
        </p>
        <label>
          Server<FormSelect
            tooltip="Server - choose where to look for the directory."
            name="server"
            label="Server"
            value={server()}
            onValue={setServer}
            options={shell.servers().filter((s) => s.status === "connected")
              .map((s) => ({ value: s.id, label: s.label }))}
          />
        </label>
        <label>
          Path<FormInput
            name="directory"
            class="otk-path"
            required
            value={path()}
            placeholder="/home/me/Projects/my-project"
            onInput={(e) => setPath(e.currentTarget.value)}
          />
        </label>
      </Form>
      <ScrollRegion
        as="section"
        frameClass="otk-template-paths-frame"
        class="otk-template-paths"
        aria-label="Scanned projects"
      >
        <strong>From path templates</strong>
        <Show when={picker.state.loading}>
          <p class="otk-muted">Scanning directories...</p>
        </Show>
        <Show when={picker.state.error}>
          <p class="otk-muted">Directories unavailable</p>
        </Show>
        <For each={picker.state.paths} keyed={false}>
          {(directory) => (
            <button
              {...tooltip(
                "Suggested directory - fill the directory field with this path.",
              )}
              type="button"
              class="otk-path"
              onClick={() => setPath(directory())}
            >
              {directory()}
            </button>
          )}
        </For>
        <Show
          when={!picker.state.loading && !picker.state.error &&
            !picker.state.paths.length}
        >
          <p class="otk-muted">
            No matching directories. Set path templates in Settings, or type a
            path above.
          </p>
        </Show>
      </ScrollRegion>
    </>
  );
}

const autoProgramsLabel = "Auto group programs by owner";
const autoProgramsHelp =
  "Projects whose GitHub remote has the same owner or organization share a program. A program you choose for a project always wins.";

/** Server-scoped templates and host-owned project controls live with inbox UI. */
export function ProjectSettings(props: {
  programs: ServerResources["programs"];
  chooseAuto: ServerResources["chooseAutoPrograms"];
  requestedAuto: ServerResources["requestedAutoPrograms"];
  chooseTemplates: ServerResources["chooseTemplates"];
  requestedTemplates: ServerResources["requestedTemplates"];
}): import("solid-js").Element {
  const shell = useShellPorts();
  const { commands } = useCommandPorts();
  return (
    <section class="otk-project-settings" aria-label="Project settings">
      <h2>Projects</h2>
      <PreferenceControls
        group="projects"
        prefs={shell.toggles.state.prefs}
        ready={shell.toggles.state.ready}
        onSet={(key, value) => commands.run("prefs.set", { key, value })}
      >
        <For each={shell.servers()} keyed={(s) => s.id}>
          {(s) => {
            const replica = () => props.programs(s().id);
            const requested = () => props.requestedAuto(s().id);
            const ready = () => s().status === "connected" && replica().ready;
            return (
              <SettingsToggle
                label={shell.servers().length > 1
                  ? `${autoProgramsLabel} - ${s().label}`
                  : autoProgramsLabel}
                tooltip={autoProgramsHelp}
                role="switch"
                checked={requested() ?? replica().auto}
                unsettled={requested() !== undefined}
                disabled={!ready()}
                onChange={(value) => {
                  if (ready()) props.chooseAuto(s().id, value);
                }}
              />
            );
          }}
        </For>
      </PreferenceControls>
      <For each={shell.servers()} keyed={(s) => s.id}>
        {(s) => (
          <>
            <h3>{s().label} path templates</h3>
            <Form
              title={`${s().label} path templates`}
              submitLabel="Save templates"
              tooltip="Directory templates - save these suggestions for this server."
              pending={props.requestedTemplates(s().id) !== undefined}
              onSubmit={(data) => {
                props.chooseTemplates(
                  s().id,
                  String(data.get("templates") ?? "").split("\n")
                    .map((
                      s,
                    ) => s.trim()).filter(Boolean),
                );
                return Promise.resolve();
              }}
            >
              <label>
                One path per line; use {"{project}"}{" "}
                for a directory name<FormTextarea
                  {...unsettled(
                    choicePaint(props.requestedTemplates(s().id) !== undefined),
                    "otk-path",
                  )}
                  name="templates"
                  readonly={s().status !== "connected"}
                  value={(props.requestedTemplates(s().id) ??
                    shell.inbox(s().id).state.inbox.pathTemplates).join(
                      "\n",
                    )}
                  placeholder="~/Projects/{project}/"
                />
              </label>
            </Form>
          </>
        )}
      </For>
    </section>
  );
}
