// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContainerPathField,
  containerPathFields,
  type EffectiveContainerPath,
  type ExecutionProfile,
} from "@otk/protocol";
import type { ProgramsReplica } from "@otk/client";
import { For, Show } from "solid-js";
import Disclosure from "../components/Disclosure.tsx";
import Select from "../components/Select.tsx";
import { ExecutionButton } from "./execution-cells.tsx";
import "./container-paths.css" with { type: "text" };

type Editor = ReturnType<NonNullable<ProgramsReplica["pathsEditor"]>>;
const labels: Record<ContainerPathField, string> = {
  mounts: "Read-write",
  shared: "Shared (read-write)",
  readonly: "Read-only",
};
const options = containerPathFields.map((value) => ({
  value,
  label: labels[value],
}));

export function ContainerPathLists(props: {
  paths: readonly EffectiveContainerPath[];
  editor?: Editor;
  readonly?: boolean;
  showSource?: boolean;
  note?: string;
}) {
  const enabled = () => !props.readonly && !props.editor?.pending;
  return (
    <div class="otk-container-paths">
      <For each={containerPathFields}>
        {(field) => (
          <section aria-label={labels[field]}>
            <h4 class="otk-control-label">{labels[field]}</h4>
            <ul class="otk-container-path-items">
              <For
                each={props.paths.filter((row) => row.field === field)}
                keyed={(row) => row.path}
              >
                {(row) => {
                  const restore = () =>
                    row().removedFromTemplate ||
                    row().redundant === "already-in-template";
                  const action = () =>
                    row().redundant
                      ? "Clear override"
                      : restore()
                      ? "Restore"
                      : "Remove";
                  return (
                    <li class="otk-control-row">
                      <code
                        class={{
                          "otk-control-label": true,
                          "otk-path-removed": !!row().removedFromTemplate,
                        }}
                        title={row().path}
                      >
                        {row().path}
                      </code>
                      <Show when={props.showSource}>
                        <span class="otk-container-path-source">
                          {row().redundant === "already-in-template"
                            ? "already in template"
                            : row().redundant === "not-in-template"
                            ? "not in template"
                            : row().removedFromTemplate
                            ? "removed here"
                            : row().source === "instance-add"
                            ? "added here"
                            : "template"}
                        </span>
                      </Show>
                      <Show when={props.editor}>
                        {(editor) => (
                          <ExecutionButton
                            label={action()}
                            help={`${action()} ${row().path}`}
                            enabled={enabled}
                            run={() =>
                              editor().edit({
                                field,
                                [row().removedFromTemplate ? "add" : "remove"]:
                                  [row().path],
                              })}
                          />
                        )}
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </section>
        )}
      </For>
      <Show when={props.editor}>
        {(editor) => (
          <div
            class="otk-control-row otk-container-path-add"
            aria-busy={editor().pending ? "true" : "false"}
          >
            <input
              class="otk-container-path-input"
              type="text"
              aria-label="Path"
              value={editor().path}
              disabled={!enabled()}
              onInput={(event) => editor().setPath(event.currentTarget.value)}
            />
            <Select
              label="Path list"
              options={options}
              value={editor().field}
              onValue={(field) =>
                editor().setField(field as ContainerPathField)}
              readonly={!enabled()}
            />
            <ExecutionButton
              label="Add"
              help="Add path"
              enabled={() => enabled() && !!editor().path}
              run={() => editor().add()}
            />
            <span
              role="status"
              aria-label="Path save status"
              class="otk-container-path-feedback"
            >
              {editor().pending ? "Saving paths..." : editor().error}
            </span>
          </div>
        )}
      </Show>
      <p class="otk-container-path-feedback">{props.note ?? ""}</p>
    </div>
  );
}

export function ProfilePaths(props: {
  connected: boolean;
  profile?: ExecutionProfile;
  editor?: Editor;
  placement: string;
}) {
  return (
    <Show when={props.profile?.effectivePaths !== undefined && props.profile}>
      {(profile) => (
        <Disclosure
          kind="containerPaths"
          variant="label"
          label="Paths"
          accessibleLabel="Paths"
          identity={{
            scope: `container-paths:${props.placement}`,
            id: profile().key,
          }}
          hasContent={() => true}
        >
          {() => (
            <ContainerPathLists
              paths={profile().effectivePaths!}
              editor={props.editor}
              readonly={!props.connected}
              showSource
            />
          )}
        </Disclosure>
      )}
    </Show>
  );
}

export function profilePathsEditor(
  programs: Pick<ProgramsReplica, "pathsEditor">,
  profile?: ExecutionProfile,
) {
  if (profile?.effectivePaths === undefined) return;
  return programs.pathsEditor?.(
    profile.instance
      ? { instance: profile.instance }
      : { scope: profile.scope },
  );
}
