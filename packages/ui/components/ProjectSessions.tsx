// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { TreeNode } from "./Tree.tsx";
import ChromeMeta, { MetaItem, SectionHeader } from "./ChromeMeta.tsx";
import { BoundDisclosure } from "./Disclosure.tsx";
import { solidState } from "../state/binding.ts";
import { sessionSummary } from "@otk/client";
import { useOperationReporter } from "../keyboard/context.tsx";
import "./ProjectSessions.css" with { type: "text" };
import ActionButton from "./ActionButton.tsx";
import { type ServerResources, snapshotSessionContents } from "@otk/client";
import SidebarRow, { SidebarFeedback, SidebarFrame } from "./SidebarRow.tsx";
import OwnerIndicator from "./OwnerIndicator.tsx";
import { ControlIcon } from "./ControlValue.tsx";
import ProgressStatus from "./ProgressStatus.tsx";
import {
  createEffect,
  createMemo,
  createUniqueId,
  onCleanup,
  Show,
} from "solid-js";
import VirtualList from "./VirtualList.tsx";
import TitleEditor, { TitleFeedback } from "./TitleEditor.tsx";
import type {
  InboxSnapshot,
  IndexEntry,
  SessionTreeTarget,
} from "@otk/protocol";
import {
  createEntityStateStore,
  createListInteraction,
  createSessionTree,
  type Disclosures,
  type DisclosureState,
  type EntityStateStore,
  lamp,
  type ListInteraction,
  type MergedEntry,
  type MergedMetadata,
  type ProjectSelection,
  type Selection,
  SESSION_TREE_DISCLOSURES,
  type SessionListRow,
  type SessionRename,
  type SessionTreeItem,
  sessionTreeView,
  sessionWorkStatus,
  sidebarTimer,
  usageCost,
} from "@otk/client";
import StatusLight from "./StatusLight.tsx";
import SidebarTimer from "./SidebarTimer.tsx";
import SessionStateMeta from "./SessionStateMeta.tsx";
import { entityKey, MAX_SESSION_TITLE, taskEntityID } from "@otk/protocol";
import UsageCost from "./UsageCost.tsx";
import { PlusIcon, SearchIcon, SessionsIcon } from "./ChromeIcons.tsx";
import {
  ownedAction,
  ownedCommand,
  selectionFocus,
  useCommandPorts,
} from "../keyboard/context.tsx";
import { canFocus, focusControl } from "../keyboard/focus.ts";
import { contextTarget } from "./context-target.ts";
import { sessionState } from "./selection.ts";
import { digestLabel, digestProgress } from "@otk/client";
import { orderInteraction } from "./order-interaction.ts";
import { ADD_TO_TASK, AddToTaskIcon } from "./TaskPicker.tsx";

/** Reusable presentation of the client-owned task/session hierarchy. */
export interface ProjectSessionsProps {
  disclosure: Disclosures;
  entries?: readonly MergedEntry[];
  rows?(query: string): SessionListRow[];
  onRows?(keys: readonly string[], query: string): void;
  progress?: { busy: boolean; announcement: string };
  metadata?(id: string): MergedMetadata | undefined;
  executionOwner?(
    entry: Pick<
      import("@otk/protocol").SessionMetadata,
      "directory" | "owner" | "ownerKind" | "ownerSource"
    >,
  ): import("@otk/client").ExecutionIndicator | undefined;
  entry?(id: string): IndexEntry | undefined;
  interaction?: ListInteraction;
  holdOrder?(): () => void;
  project?: ProjectSelection;
  now?: number;
  collection?(query: string): ReturnType<ServerResources["sessionCollection"]>;
  selected?: Selection;
  rename?: SessionRename;
  showCost?: boolean;
  cost?(sessionID: string): number | undefined;
  connected(id: string): boolean;
  inbox(id: string): InboxSnapshot;
  entities?(id: string): EntityStateStore;
  onOpen(entry: Pick<MergedEntry, "id" | "sidecarId">): void | Promise<unknown>;
  onCreate(project: ProjectSelection): void | Promise<unknown>;
  page?: boolean;
  canAdd?(id: string): boolean;
}
export default function ProjectSessions(
  props: ProjectSessionsProps,
): import("solid-js").Element {
  const local = createListInteraction(solidState);
  const interaction = () => props.interaction ?? local;
  const query = () => interaction().query;
  const standalone = createEntityStateStore({
    read: () =>
      props.project ? props.inbox(props.project.sidecarId).entities : undefined,
    factory: solidState,
  });
  onCleanup(() => standalone.stop());
  const entities = () =>
    props.entities?.(props.project!.sidecarId) ?? standalone;
  createEffect(
    () =>
      [
        props.project
          ? props.inbox(props.project.sidecarId).entities
          : undefined,
        props.project ? props.connected(props.project.sidecarId) : false,
      ] as const,
    ([, connected]) => {
      if (!props.project || props.entities) return;
      standalone.stale(!connected);
      standalone.observe("all", "historical");
    },
  );
  const orderInput = orderInteraction(() => props.holdOrder?.() ?? (() => {}));
  const report = useOperationReporter();
  let visibleKeys: readonly string[] = [];
  onCleanup(() => props.onRows?.([], query()));
  let search!: HTMLInputElement;
  ownedCommand(useCommandPorts(), {
    id: props.page ? "session.find-discovered" : "session.find",
    title: "Find a session",
    category: "Session",
    context: { kind: "panel", order: 10 },
    enabled: () => !!props.project && canFocus(search),
    run: () => {
      focusControl(search);
    },
  });
  const open = ownedAction(
    props.page ? "discovered.session.open" : "project.session.open",
    props.onOpen,
    {
      arguments: {
        type: "object",
        properties: { id: { type: "string" }, sidecarId: { type: "string" } },
      },
    },
  );
  const commands = useCommandPorts().commands;
  const create = ownedAction(
    props.page ? "discovered.session.new" : "project.session.new",
    props.onCreate,
    {
      arguments: {
        type: "object",
        properties: {
          sidecarId: { type: "string" },
          directory: { type: "string" },
        },
      },
    },
  );
  const run = (promise: Promise<unknown>) => {
    const target = props.project;
    void promise.catch((cause) =>
      report(cause, { actionLabel: "Opening session", target })
    );
  };
  const hierarchy = createSessionTree();
  const collection = createMemo(() => props.collection?.(query()));
  const discovered = createMemo(() =>
    props.page ? collection()?.discovered : undefined
  );
  const state = () =>
    (props.page ? discovered()?.state : collection()?.state) ??
      snapshotSessionContents(props.entries, allRows());
  const busy = () => state() === "loading" || !!collection()?.progress.busy;
  const bind = ({ kind, sidecarId: scope, id }: SessionTreeTarget) =>
    props.disclosure.bind(SESSION_TREE_DISCLOSURES[kind], { scope, id });
  const allRows = createMemo(() => {
    const answer = collection();
    if (answer) return props.page ? discovered()!.rows : answer.rows;
    const project = props.project;
    return project && (props.entries || props.rows)
      ? props.rows?.(query()) ?? hierarchy.rows(
        (props.entries ?? []).filter((e) => e.sidecarId === project.sidecarId),
        props.inbox(project.sidecarId).tasks,
        project.directory,
        query(),
      )
      : [];
  });
  const tree = createMemo(() => {
    const bindings = new Map<string, DisclosureState>();
    const rows = props.project
      ? sessionTreeView(allRows(), props.project, (item) => {
        const disclosure = bind(item.target);
        bindings.set(item.key, disclosure);
        return disclosure.open();
      })
      : [];
    return { rows, bindings };
  });
  const rows = () => tree().rows;
  const byKey = createMemo(() =>
    new Map(rows().map((item) => [item.key, item]))
  );
  const keys = createMemo(() => rows().map((row) => row.key));
  const merged = (id: string): MergedEntry => {
    const raw = props.entry?.(id),
      projected = props.metadata?.(id) ??
        props.entries?.find((e) => e.id === id);
    // Keyed authoritative facts; approval attention stays with its existing
    // shared projection. Rows borrow current facts, never a replicated entry map.
    return raw
      ? {
        ...raw,
        sidecarId: props.project!.sidecarId,
      }
      : projected as MergedEntry;
  };
  const renameKey = () => {
    const project = props.project, rename = props.rename;
    const sessionID = rename?.state.editing?.sessionID;
    if (
      !project || !rename || !sessionID || !rename.matches({
        sidecarId: project.sidecarId,
        projectDirectory: project.directory,
        sessionID,
      }, "row")
    ) return;
    return merged(sessionID)?.deleted ? undefined : sessionID;
  };
  const cost = (id: string) => {
    if (props.cost) return props.cost(id);
    const entry = merged(id);
    return props.showCost
      ? sessionSummary(entry)?.cost ?? undefined
      : undefined;
  };
  const costLabel = (id: string) => {
    const value = cost(id);
    return value === undefined ? undefined : usageCost(value);
  };
  const costDescription = (id: string) => {
    const value = cost(id);
    return value === undefined
      ? undefined
      : `Exact session cost: ${usageCost(value, "exact")}`;
  };
  const progress = createMemo(() =>
    props.progress ?? digestProgress(
      (props.entries ?? []).filter((entry) =>
        entry.sidecarId === props.project?.sidecarId &&
        entry.directory === props.project.directory
      ),
    )
  );

  function SessionBranch(propsRow: { item: SessionTreeItem }) {
    const item = () => propsRow.item;
    const row = () => item().row;
    const key = item().key;
    const entry = () => merged(key);
    // Membership is sufficient to navigate; opening owns native resolution.
    const destination = () =>
      entry() ??
        (props.page
          ? { id: key, sidecarId: props.project!.sidecarId }
          : undefined);
    const title = () => entry()?.title ?? row().title;
    const parent = () => {
      const value = row();
      return value.kind === "session" ? value.parentID : undefined;
    };
    const stateKey = entityKey("session", key);
    const disclosure = () => tree().bindings.get(key);
    const selected = () =>
      props.selected?.sidecarId === props.project!.sidecarId &&
      props.selected.sessionID === key;
    const renaming = () => renameKey() === key;
    const editing = () => renaming() && props.rename!.editing;
    let control: HTMLButtonElement | undefined;
    const bindFocus = selectionFocus("session", selected, () => control);
    const feedbackID = createUniqueId();
    const openRow = () => {
      const session = destination();
      if (session && !editing()) run(open(session));
    };
    const ref = contextTarget(() => ({
      kind: "session",
      data: {
        sidecarId: props.project!.sidecarId,
        projectDirectory: props.project!.directory,
        directory: entry()?.directory ?? props.project!.directory,
        sessionID: key,
        title: title(),
        origin: "row" as const,
      },
    }));
    const description = () =>
      `${entry()?.deleted ? "Deleted session, " : ""}${title()}${
        parent() ? `, child of ${merged(parent()!)?.title ?? parent()}` : ""
      }${
        costLabel(key) === undefined ? "" : `, session cost ${costLabel(key)}`
      }`;
    return (
      <div
        role="group"
        aria-label={row().title}
        data-depth={item().depth - 1}
        data-parent={parent()}
      >
        <BoundDisclosure
          kind="sessionBranch"
          binding={disclosure()}
          flat
          variant="compact"
          hasContent={() => item().hasChildren}
          label={`Child sessions of ${title()}`}
          tooltip={`Child sessions - ${
            disclosure()?.open() ? "hide" : "show"
          } sub-sessions of ${title()}.`}
          focusHome={() => focusControl(control, { preventScroll: true })}
          layout={({ trigger, open, frame, titleKeys }) => (
            <TreeNode
              path={item().path}
              class="otk-session-tree otk-sidebar-tree"
              selected={selected()}
              ref={frame}
              branch={item().hasChildren
                ? open() ? "open" : "closed"
                : undefined}
              trigger={{
                variant: "cell",
                element: trigger,
                hasBox: () => item().hasChildren,
              }}
              frame={({ class: surface, children }) => (
                <SidebarFrame
                  frame={{
                    selected: selected(),
                    class: `${surface} otk-session-row ${
                      entry() ? sessionState(entry()!) : ""
                    }${editing() ? " is-editing" : ""}`,
                    ref: (element) => {
                      ref(element);
                      bindFocus(element);
                    },
                    attributes: {
                      "data-session": destination() ? key : undefined,
                      "data-status": entry()
                        ? sessionWorkStatus(entities(), stateKey)
                        : undefined,
                      title: title(),
                      onClick: openRow,
                    },
                  }}
                >
                  {children}
                </SidebarFrame>
              )}
              node={() => (
                <Show when={entry()} fallback={<SessionsIcon />}>
                  <StatusLight state={lamp(entities(), stateKey)} />
                </Show>
              )}
              feedback={() => (
                <Show
                  when={renaming() && props.rename!.state.invalid}
                >
                  <SidebarFeedback>
                    <TitleFeedback owner={props.rename!} id={feedbackID} />
                  </SidebarFeedback>
                </Show>
              )}
              header={() => (
                <SidebarRow
                  tooltip={[
                    costDescription(key),
                    `Session ${title()} - open this conversation.`,
                  ].filter(Boolean).join(". ")}
                  mainRef={(element) => control = element}
                  action={destination() && !editing()
                    ? {
                      class: "otk-session-open",
                      "aria-label": description(),
                      onKeyDown: titleKeys,
                    }
                    : undefined}
                  title={{
                    text: title(),
                    pending: renaming()
                      ? props.rename!.state.pendingTitle
                      : undefined,
                    struck: !!entry()?.deleted,
                  }}
                  editor={editing()
                    ? (
                      <TitleEditor
                        owner={props.rename!}
                        feedbackID={feedbackID}
                        label="Rename session"
                        maxLength={MAX_SESSION_TITLE}
                      />
                    )
                    : undefined}
                  controlSize={props.page ? "text" : undefined}
                  control={props.page && props.canAdd?.(key)
                    ? (
                      <ActionButton
                        class="otk-discovered-add"
                        tooltip="Add to task - move this session and its helpers into a task."
                        action={{
                          availability: () => ({ available: true }),
                          subscribe: () => () => {},
                          async run() {
                            await commands.run("task.add", {
                              sidecarId: props.project!.sidecarId,
                              directory: entry()?.directory ??
                                props.project!.directory,
                              sessionID: key,
                              title: title(),
                              origin: "row",
                            });
                            return { kind: "shown" };
                          },
                        }}
                      >
                        <AddToTaskIcon />{" "}
                        <span class="otk-control-label">{ADD_TO_TASK}</span>
                      </ActionButton>
                    )
                    : undefined}
                  meta={
                    <Show when={entry()}>
                      {(session) => (
                        <>
                          <Show when={props.executionOwner?.(session())}>
                            {(owner) => (
                              <MetaItem rank={1}>
                                <OwnerIndicator small owner={owner()} />
                              </MetaItem>
                            )}
                          </Show>
                          <SessionStateMeta
                            entities={entities()}
                            entityKey={stateKey}
                          />
                          <Show when={costLabel(key)}>
                            <MetaItem rank={6}>
                              <ChromeMeta
                                class="otk-session-cost"
                                aria-hidden="true"
                                title="Session cost"
                              >
                                <UsageCost value={cost(key)!} />
                              </ChromeMeta>
                            </MetaItem>
                          </Show>
                          <Show
                            when={session().digest?.total?.state !== "known" ||
                              (props.showCost && costLabel(key) === undefined)}
                          >
                            <MetaItem rank={7}>
                              <ChromeMeta class="otk-session-digest-state">
                                {digestLabel(session())}
                              </ChromeMeta>
                            </MetaItem>
                          </Show>
                        </>
                      )}
                    </Show>
                  }
                />
              )}
            />
          )}
        />
      </div>
    );
  }
  return (
    <nav
      ref={orderInput}
      class={props.page
        ? "otk-project-sessions otk-discovered-page"
        : "otk-project-sessions"}
      data-panel-span="full"
      aria-label={props.page ? "Discovered sessions" : "Project sessions"}
      data-session-project={props.project?.directory}
      aria-busy={busy() || progress().busy ? "true" : "false"}
    >
      <Show
        when={!busy() &&
          progress().announcement}
      >
        <span
          class="otk-session-summary-status"
          role="status"
          aria-live="polite"
        >
          {progress().announcement}
        </span>
      </Show>
      <Show
        when={props.project}
        fallback={
          <p class="otk-muted">Choose a project to browse its sessions.</p>
        }
      >
        <Show when={props.page}>
          <p class="otk-discovered-help">
            Sessions on this server that aren't in a task: older ones, and ones
            started outside OTK. Add one to a task to keep working on it there.
          </p>
        </Show>
        <div class="otk-project-session-heading">
          <label class="otk-session-search">
            <ControlIcon>
              <SearchIcon class="otk-session-search-icon" />
            </ControlIcon>
            <input
              ref={(element) => {
                search = element;
              }}
              type="search"
              aria-label="Search sessions by title"
              placeholder="Find a session"
              value={query()}
              onInput={(event) => {
                const value = event.currentTarget.value;
                interaction().search(value);
                props.onRows?.(visibleKeys, value);
              }}
            />
          </label>
          <Show when={!props.page && props.connected(props.project!.sidecarId)}>
            <button
              type="button"
              class="otk-icon-button otk-panel-new-session"
              {...tooltip(
                "New session - start a conversation in this project.",
              )}
              aria-label={`New session in ${props.project!.directory}`}
              onClick={() => run(create(props.project!))}
            >
              <PlusIcon />
            </button>
          </Show>
        </div>
        <div class="otk-project-session-content">
          {/* Loading drops query membership, not the existing rename row. */}
          <Show when={state() !== "loading" || renameKey() !== undefined}>
            <VirtualList
              class="otk-project-session-tree otk-sidebar-list"
              label="Task groups and sessions"
              keys={state() === "loading" ? [] : keys()}
              onRange={(keys) => {
                visibleKeys = keys;
                props.onRows?.(keys, query());
              }}
              samples={[{ role: "session", class: "otk-sidebar-row-grid" }, {
                role: "heading",
                class: "otk-sidebar-row-grid",
              }]}
              role={(key) => byKey().get(key)?.row.kind ?? "session"}
              position={props.interaction}
              itemAttributes={(key) => {
                const row = byKey().get(key)?.row;
                return row?.kind === "session"
                  ? { "aria-posinset": row.position, "aria-setsize": row.size }
                  : { role: "presentation" };
              }}
              onPosition={(position) => {
                props.interaction?.position(position);
              }}
              pinned={renameKey() === undefined ? [] : [renameKey()!]}
              render={(key) => {
                const initial = byKey().get(key)!;
                const item = () => byKey().get(key) ?? initial;
                if (initial.row.kind === "heading") {
                  const group = initial.row.group;
                  const found = group === "discovered";
                  const disclosure = () => tree().bindings.get(key);
                  const taskKey = group
                    ? entityKey("task", taskEntityID("task", group))
                    : undefined;
                  const status = () => lamp(entities(), taskKey);
                  const foundLamp = () => collection()?.discoveredLamp;
                  const timer = () =>
                    taskKey && props.now !== undefined
                      ? sidebarTimer(
                        status(),
                        entities().get(taskKey)?.runStartedAt,
                        props.now,
                      )
                      : undefined;
                  return (
                    <h3
                      class={found
                        ? "otk-session-group otk-discovered-section"
                        : "otk-session-group"}
                      data-session-group={group}
                      aria-label={item().row.title}
                    >
                      <SectionHeader
                        sidebar
                        class="otk-session-tree"
                        path={item().path}
                        hasChildren={item().hasChildren}
                        label={item().row.title}
                        count={(() => {
                          const row = item().row;
                          return row.kind === "heading" ? row.count ?? 0 : 0;
                        })()}
                        kind={found
                          ? "discovered"
                          : group
                          ? "taskHeading"
                          : "noTask"}
                        binding={disclosure()}
                        focusHome={() =>
                          focusControl(search, { preventScroll: true })}
                        leading={() => (
                          <Show when={group} fallback={<SessionsIcon />}>
                            <Show
                              when={found}
                              fallback={<StatusLight state={status()} />}
                            >
                              <StatusLight
                                state={lamp(foundLamp())}
                              />
                            </Show>
                          </Show>
                        )}
                        sidebarMeta={() => <SidebarTimer value={timer()} />}
                      />
                    </h3>
                  );
                }
                return <SessionBranch item={item()} />;
              }}
            />
          </Show>
          <Show when={state() === "empty" && !!query().trim()}>
            <p class="otk-project-session-empty otk-muted">
              No matching sessions
            </p>
          </Show>
        </div>
        <div class="otk-session-loading-slot">
          <Show when={busy()}>
            <ProgressStatus
              class="otk-session-loading-row"
              text={collection()?.progress.text || "Loading sessions..."}
            />
          </Show>
        </div>
      </Show>
    </nav>
  );
}
