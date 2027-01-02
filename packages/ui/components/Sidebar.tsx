// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import PaneState from "./PaneState.tsx";
import ButtonFace from "./ButtonFace.tsx";
import { PlusIcon } from "./ChromeIcons.tsx";
import "./Sidebar.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import { selection } from "./selection.ts";
import SelectionContent from "./SelectionContent.tsx";
import { For, Show } from "solid-js";
import { sidebarTime } from "../state/sidebar-time.ts";
import {
  age,
  createEntityStateStore,
  entityLabel,
  type EntityStateStore,
  lamp,
  lampRunning,
  type MergedEntry,
  projectGroups,
  sessionKey,
  sessionWorkStatus,
  type SidecarState,
} from "@otk/client";
import ConnectionBadge from "./ConnectionBadge.tsx";
import StatusLight from "./StatusLight.tsx";
import ChromeMeta from "./ChromeMeta.tsx";
import TimeText from "./TimeText.tsx";
import { entityKey } from "@otk/protocol";
import SessionStateMeta from "./SessionStateMeta.tsx";
import { onCleanup } from "solid-js";
import { ownedAction } from "../keyboard/context.tsx";
export function shortDirectory(directory: string): string {
  return directory.split(/[\\/]/).filter(Boolean).slice(-2).join("/") ||
    directory;
}
export default function Sidebar(
  props: {
    sidecars: SidecarState[];
    entries: MergedEntry[];
    entities?(server: string): EntityStateStore;
    selected?: string;
    onOpen(entry: MergedEntry): void;
    onCreate(sidecarId: string, directory: string): void;
    onSettings(): void;
    actions?: import("solid-js").Element;
  },
): import("solid-js").Element {
  const now = sidebarTime(60_000);
  const absent = createEntityStateStore({ read: () => undefined });
  onCleanup(() => absent.stop());
  const entities = (server: string) => props.entities?.(server) ?? absent;
  const open = ownedAction(
    "sidebar.session.open",
    (entry: MergedEntry) => props.onOpen(entry),
    {
      arguments: {
        type: "object",
        properties: { id: { type: "string" }, sidecarId: { type: "string" } },
      },
    },
  );
  const create = ownedAction(
    "sidebar.session.new",
    (input: { id: string; directory: string }) =>
      props.onCreate(input.id, input.directory),
    {
      arguments: {
        type: "object",
        properties: { id: { type: "string" }, directory: { type: "string" } },
      },
    },
  );
  const settings = ownedAction("sidebar.settings", () => props.onSettings());
  return (
    <aside class="otk-sidebar" aria-label="Sessions">
      <header class="otk-brand">
        <strong>OTK</strong>
        <span>Open Terminal Kit</span>
      </header>
      <Show when={props.actions}>
        <nav class="otk-sidebar-commands" aria-label="Commands">
          {props.actions}
        </nav>
      </Show>
      <ScrollRegion axis="y" class="otk-sidebar-scroll">
        <For each={props.sidecars} keyed={(item) => item.id}>
          {(sidecar) => (
            <section class="otk-sidecar-group" data-sidecar={sidecar().id}>
              <h2>{sidecar().label}</h2>
              <ConnectionBadge
                sidecar={sidecar()}
                label={false}
                onSettings={props.onSettings}
              />
              <Show
                when={sidecar().status === "login required" ||
                  sidecar().status === "setup required"}
              >
                <button
                  {...tooltip(
                    "Directory grouping - switch between grouped and flat session lists.",
                  )}
                  type="button"
                  onClick={() =>
                    void settings()}
                >
                  Configure connection
                </button>
              </Show>
              <For
                each={projectGroups(props.entries, sidecar().id)}
                keyed={(item) =>
                  item.directory}
              >
                {(group) => (
                  <section class="otk-project" data-project={group().directory}>
                    <div class="otk-project-header">
                      <h3 title={group().directory}>
                        {shortDirectory(group().directory)}
                      </h3>
                      <ButtonFace
                        help="New session - start a conversation in this directory."
                        type="button"
                        class="otk-icon-button otk-legacy-new-session"
                        aria-label={`New session in ${group().directory}`}
                        disabled={sidecar().status !== "connected"}
                        onClick={() =>
                          void create({
                            id: sidecar().id,
                            directory: group().directory,
                          })}
                      >
                        <PlusIcon />
                      </ButtonFace>
                    </div>
                    <For
                      each={group().entries}
                      keyed={(item) =>
                        item.id}
                    >
                      {(entry) => (
                        <button
                          {...tooltip(
                            `Session ${entry().title} - open this conversation.`,
                          )}
                          type="button"
                          {...selection({
                            class: "otk-legacy-session-row",
                            kind: "current",
                            selected: props.selected ===
                              sessionKey(entry().sidecarId, entry().id),
                          })}
                          data-session={entry().id}
                          data-status={sessionWorkStatus(
                            entities(entry().sidecarId),
                            entityKey("session", entry().id),
                          )}
                          data-otk-selection="vertical"
                          onClick={() => void open(entry())}
                        >
                          <SelectionContent class="otk-sidebar-session-content">
                            <span class="otk-row-title">{entry().title}</span>
                            <ChromeMeta>
                              <TimeText
                                time={age(entry().timeUpdated, now())}
                              />
                            </ChromeMeta>
                            <ChromeMeta class="otk-row-status">
                              <StatusLight
                                state={lamp(
                                  entities(entry().sidecarId),
                                  entityKey("session", entry().id),
                                )}
                                running={lampRunning(
                                  entities(entry().sidecarId),
                                  entityKey("session", entry().id),
                                )}
                                dependencies={entities(entry().sidecarId)
                                    .isStale
                                  ? undefined
                                  : entities(entry().sidecarId).get(
                                    entityKey("session", entry().id),
                                  )?.dependencies}
                                unsentDrafts={entities(entry().sidecarId)
                                    .isStale
                                  ? undefined
                                  : entities(entry().sidecarId).get(
                                    entityKey("session", entry().id),
                                  )?.unsentDrafts}
                              />
                              {entityLabel(
                                entities(entry().sidecarId),
                                entityKey("session", entry().id),
                              )}
                            </ChromeMeta>
                            <span class="otk-attention">
                              <SessionStateMeta
                                entities={entities(entry().sidecarId)}
                                entityKey={entityKey("session", entry().id)}
                              />
                            </span>
                          </SelectionContent>
                        </button>
                      )}
                    </For>
                  </section>
                )}
              </For>
            </section>
          )}
        </For>
        <Show when={!props.entries.some((entry) => !entry.parentID)}>
          <PaneState
            class="otk-muted otk-empty"
            message="No sessions yet. Start a session from a project."
          />
        </Show>
      </ScrollRegion>
      <button
        {...tooltip("Server settings - open connection and session settings.")}
        type="button"
        class="otk-settings-entry"
        onClick={() => void settings()}
      >
        Settings / servers
      </button>
    </aside>
  );
}
