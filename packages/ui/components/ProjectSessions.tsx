// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { TreeNode } from "./Tree.tsx";
import ChromeMeta, { MetaItem, SectionHeader } from "./ChromeMeta.tsx";
import { BoundDisclosure } from "./Disclosure.tsx";
import { age, countLabel, sessionSummary } from "@otk/client";
import { useOperationReporter } from "../keyboard/context.tsx";
import "./ProjectSessions.css" with { type: "text" };
import ActionButton from "./ActionButton.tsx";
import SidebarRow, { SidebarFeedback, SidebarFrame } from "./SidebarRow.tsx";
import OwnerIndicator from "./OwnerIndicator.tsx";
import SearchField from "./SearchField.tsx";
import ProgressStatus from "./ProgressStatus.tsx";
import PaneState from "./PaneState.tsx";
import { createMemo, createUniqueId, For, onCleanup, Show } from "solid-js";
import { bindSessionTree } from "../state/session-tree.ts";
import VirtualList from "./VirtualList.tsx";
import TitleEditor, { TitleFeedback } from "./TitleEditor.tsx";
import type {
  InboxSnapshot,
  IndexEntry,
  SessionTreeTarget,
} from "@otk/protocol";
import {
  type Disclosures,
  type DisclosureState,
  type EntityStateStore,
  isReadStateBusy,
  lamp,
  lampRunning,
  type MergedEntry,
  type MergedMetadata,
  type ProjectSelection,
  type ReadState,
  type Selection,
  SESSION_TREE_DISCLOSURES,
  type SessionListRow,
  sessionMapDisclosure,
  sessionMapFace,
  type SessionMapFilterCounts,
  type SessionMapFilters,
  type SessionRename,
  type SessionTreeItem,
  sessionWorkStatus,
  sidebarTimer,
  usageCost,
} from "@otk/client";
import StatusLight from "./StatusLight.tsx";
import SidebarTimer from "./SidebarTimer.tsx";
import SessionStateMeta from "./SessionStateMeta.tsx";
import { entityKey, MAX_SESSION_TITLE, taskEntityID } from "@otk/protocol";
import UsageCost from "./UsageCost.tsx";
import {
  ArrowLeftIcon,
  MoreIcon,
  PlusIcon,
  SessionsIcon,
} from "./ChromeIcons.tsx";
import { FolderIcon } from "./ProjectChip.tsx";
import { contextMenuAtCenter } from "./ContextMenu.tsx";
import TimeText from "./TimeText.tsx";
import {
  sessionMapEmptyMessage,
  sessionMapToggles,
} from "./session-map-presentation.ts";
import {
  ownedAction,
  ownedCommand,
  selectionFocus,
  useCommandPorts,
} from "../keyboard/context.tsx";
import { canFocus, focusControl } from "../keyboard/focus.ts";
import { contextTarget } from "./context-target.ts";
import { sessionState, toggle } from "./selection.ts";
import { digestLabel, digestProgress } from "@otk/client";
import { orderInteraction } from "./order-interaction.ts";
import { ADD_TO_TASK, AddToTaskIcon } from "./TaskPicker.tsx";
import { sessionMapOpenOutcome } from "./session-open.ts";

/** Reusable presentation of the client-owned task/session hierarchy. */
export interface ProjectSessionsProps {
  disclosure: Disclosures;
  entries?: readonly MergedEntry[];
  rows: SessionListRow[];
  onRows?(keys: readonly string[], query: string): void;
  progress?: { busy: boolean; announcement: string };
  metadata?(id: string): MergedMetadata | undefined;
  executionOwner?(
    entry: Pick<
      import("@otk/protocol").SessionMetadata,
      "directory" | "owner" | "ownerKind" | "ownerSource"
    >,
  ): import("@otk/client").ExecutionIndicator | undefined;
  onOpenOwnerDrain?(owner: import("@otk/client").ExecutionIndicator): void;
  entry?(id: string): IndexEntry | undefined;
  query: string;
  onSearch(value: string): void;
  position?: { scrollTop: number; anchor?: import("@otk/client").WindowAnchor };
  onPosition?(position: NonNullable<ProjectSessionsProps["position"]>): void;
  holdOrder?(): () => void;
  project?: ProjectSelection;
  now?: number;
  state: ReadState<SessionListRow[]>;
  loadingText?: string;
  discoveredLamp?: import("@otk/protocol").EntityLamp;
  discoveredDependencies?: number;
  discoveredUnsentDrafts?: number;
  selected?: Selection;
  rename?: SessionRename;
  showCost?: boolean;
  cost?(sessionID: string): number | undefined;
  connected(id: string): boolean;
  inbox(id: string): InboxSnapshot;
  entities(id: string): EntityStateStore;
  onOpen(entry: Pick<MergedEntry, "id" | "sidecarId">): void | Promise<unknown>;
  onCreate(project: ProjectSelection): void | Promise<unknown>;
  page?: boolean;
  canAdd?(id: string): boolean;
  map?: {
    title: string;
    description: string;
    newLabel?: string;
    newTooltip?: string;
    newUnshown?: string;
    newRecovery?: string;
    filters: SessionMapFilters;
    counts: SessionMapFilterCounts;
    back?: import("@otk/client").ActionControl;
    onToggle(name: keyof SessionMapFilters): void;
    session(
      id: string,
    ): {
      title?: string;
      opened?: boolean;
      archived?: boolean;
      active?: boolean;
      timeCreated?: number;
    } | undefined;
    onSelectTask?(id: string): void | Promise<unknown>;
  };
}
export default function ProjectSessions(
  props: ProjectSessionsProps,
): import("solid-js").Element {
  const query = () => props.query;
  const entities = () => props.entities(props.project!.sidecarId);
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
  const openSession = ownedAction(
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
  const state = () => props.state.tag;
  const busy = () => isReadStateBusy(props.state);
  const mapToggle = (
    name: keyof SessionMapFilters,
  ): import("@otk/client").ActionControl => ({
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    run() {
      props.map?.onToggle(name);
      return Promise.resolve({ kind: "shown" });
    },
  });
  const clearSearch: import("@otk/client").ActionControl = {
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    run() {
      props.onSearch("");
      props.onRows?.(visibleKeys, "");
      focusControl(search);
      return Promise.resolve({ kind: "shown" });
    },
  };
  const failed = () => {
    const read = props.state;
    return read.tag === "failed" ? read.cause : undefined;
  };
  const bind = ({ kind, sidecarId: scope, id }: SessionTreeTarget) =>
    props.disclosure.bind(SESSION_TREE_DISCLOSURES[kind], { scope, id });
  const { row: byKey, keys } = bindSessionTree({
    rows: () => props.rows,
    project: () => props.project,
    bind: (target) =>
      sessionMapDisclosure(bind(target), () => !!props.map && !!query().trim()),
  });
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
    const target = () => ({
      sidecarId: props.project!.sidecarId,
      sessionID: key,
    });
    const title = () =>
      props.rename?.requestedTitle?.(target()) ?? entry()?.title ??
        props.map?.session(key)?.title ?? row().title;
    const mapFace = () => sessionMapFace(props.map?.session(key));
    const mapRoot = () =>
      row().kind === "session" &&
      (row() as Extract<SessionListRow, { kind: "session" }>).depth === 0;
    const hiddenSubs = () => {
      const value = row();
      return value.kind === "session" ? value.hiddenSubs : undefined;
    };
    const historyTask = () => {
      const value = row();
      return value.kind === "session" && value.depth === 0 &&
          value.group === "map-history"
        ? value.taskTitle
        : undefined;
    };
    const mapAge = () => {
      const at = props.map?.session(key)?.timeCreated ?? entry()?.timeCreated;
      return at !== undefined && props.now !== undefined
        ? age(at, props.now)
        : undefined;
    };
    const parent = () => {
      const value = row();
      return value.kind === "session" ? value.parentID : undefined;
    };
    const stateKey = entityKey("session", key);
    const disclosure: DisclosureState = sessionMapDisclosure(
      bind(item().target),
      () => !!props.map && !!query().trim(),
    );
    const selected = () =>
      props.selected?.sidecarId === props.project!.sidecarId &&
      props.selected.sessionID === key;
    const renaming = () => renameKey() === key;
    const editing = () => renaming() && props.rename!.editing;
    let control: HTMLButtonElement | undefined;
    let moreControl: HTMLElement | undefined;
    const bindFocus = selectionFocus("session", selected, () => control);
    const feedbackID = createUniqueId();
    const openRow = () => {
      const session = destination();
      if (session && !editing()) run(openSession(session));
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
          binding={disclosure}
          flat
          variant="compact"
          hasContent={() => item().hasChildren}
          label={`Child sessions of ${title()}`}
          tooltip={`Child sessions - ${
            disclosure.open() ? "hide" : "show"
          } sub-sessions of ${title()}.`}
          focusHome={() => focusControl(control, { preventScroll: true })}
          layout={({ trigger, open, frame, titleKeys }) => (
            <TreeNode
              layout={props.map ? "map" : undefined}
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
                    unsettled:
                      (row().kind === "session" && "unsettled" in row() ||
                          props.rename?.pendingWrites?.(target()).length)
                        ? {
                          settled: "var(--otk-muted, currentColor)",
                          requested: "currentColor",
                        }
                        : undefined,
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
                <Show when={entry() || props.map} fallback={<SessionsIcon />}>
                  <StatusLight
                    state={lamp(entities(), stateKey)}
                    running={lampRunning(entities(), stateKey)}
                    dependencies={entities().isStale
                      ? undefined
                      : entities().get(stateKey)?.dependencies}
                    unsentDrafts={entities().isStale
                      ? undefined
                      : entities().get(stateKey)?.unsentDrafts}
                  />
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
                  layout={props.map ? "map" : undefined}
                  artwork={props.map ? false : undefined}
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
                  control={props.page && (!props.map || mapRoot())
                    ? (
                      <>
                        <Show when={props.canAdd?.(key)}>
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
                        </Show>
                        <Show
                          when={props.map && !props.map.session(key)?.opened}
                        >
                          <ActionButton
                            class="otk-map-open-session"
                            label={mapFace().action}
                            action={{
                              availability: () =>
                                props.connected(props.project!.sidecarId)
                                  ? { available: true }
                                  : {
                                    available: false,
                                    reason: "Reconnect to open this session.",
                                  },
                              subscribe: () => () => {},
                              async run() {
                                const session = destination();
                                const opened = session &&
                                  await openSession(session);
                                return sessionMapOpenOutcome(
                                  opened,
                                  target(),
                                  title(),
                                );
                              },
                            }}
                          >
                            {mapFace().action}
                          </ActionButton>
                          <ActionButton
                            class="otk-icon-button"
                            label={`More actions for ${title()}`}
                            ref={(element) => moreControl = element}
                            action={{
                              availability: () => ({ available: true }),
                              subscribe: () => () => {},
                              run() {
                                contextMenuAtCenter(moreControl!);
                                return Promise.resolve({ kind: "shown" });
                              },
                            }}
                          >
                            <MoreIcon />
                          </ActionButton>
                        </Show>
                      </>
                    )
                    : undefined}
                  meta={
                    <>
                      <Show when={props.map && hiddenSubs()}>
                        <MetaItem rank={1}>
                          <ChromeMeta class="otk-map-subcount">
                            {hiddenSubs()} sub
                          </ChromeMeta>
                        </MetaItem>
                      </Show>
                      <Show when={props.map && mapRoot() && mapFace().status}>
                        <MetaItem rank={1}>
                          <ChromeMeta class="otk-map-badge">
                            {mapFace().status}
                          </ChromeMeta>
                        </MetaItem>
                      </Show>
                      <Show
                        when={props.map && historyTask()}
                      >
                        {(name) => (
                          <MetaItem rank={2}>
                            <ChromeMeta>{name()}</ChromeMeta>
                          </MetaItem>
                        )}
                      </Show>
                      <Show when={props.map && mapAge()}>
                        {(time) => (
                          <MetaItem rank={3}>
                            <TimeText time={time()} class="otk-map-age" />
                          </MetaItem>
                        )}
                      </Show>
                      <Show when={entry()}>
                        {(session) => (
                          <>
                            <Show when={props.executionOwner?.(session())}>
                              {(owner) => (
                                <MetaItem rank={1}>
                                  <OwnerIndicator
                                    small
                                    owner={owner()}
                                    onOpenDrain={props.onOpenOwnerDrain}
                                  />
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
                              when={session().digest?.total?.state !==
                                  "known" ||
                                (props.showCost &&
                                  costLabel(key) === undefined)}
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
                    </>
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
        ? `otk-project-sessions otk-discovered-page${
          props.map ? " otk-session-map" : ""
        }`
        : "otk-project-sessions"}
      data-panel-span="full"
      aria-label={props.map?.title ??
        (props.page ? "Discovered sessions" : "Project sessions")}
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
          <PaneState message="Choose a project to browse its sessions." />
        }
      >
        <Show when={props.page && !props.map}>
          <p class="otk-discovered-help">
            {props.map?.description ??
              "Sessions on this server that aren't in a task: older ones, and ones started outside OTK. Add one to a task to keep working on it there."}
          </p>
        </Show>
        <div class="otk-project-session-heading">
          <Show when={props.map?.back}>
            {(action) => (
              <ActionButton
                class="otk-icon-button"
                label="Back to project"
                tooltip="Back to the project Session map."
                action={action()}
              >
                <ArrowLeftIcon />
              </ActionButton>
            )}
          </Show>
          <Show when={props.map}>
            <div class="otk-map-title">
              <h1>{props.map!.title}</h1>
              <p class="otk-map-summary">{props.map!.description}</p>
            </div>
          </Show>
          <SearchField
            frame="panel"
            class="otk-session-search"
            surface={props.map ? "bordered" : "ghost"}
            inputRef={(element) => search = element}
            label="Search sessions by title"
            placeholder="Find a session"
            value={query()}
            onQuery={(value) => {
              props.onSearch(value);
              props.onRows?.(visibleKeys, value);
            }}
          />
          <Show when={props.map}>
            <div
              class="otk-map-filters"
              role="group"
              aria-label="Session visibility"
            >
              <For
                each={sessionMapToggles(props.map!.filters, props.map!.counts)}
                keyed={(toggle) => toggle.key}
              >
                {(choice) => (
                  <ActionButton
                    selection={toggle({
                      on: choice().pressed,
                      class: "otk-map-filter",
                    })}
                    action={mapToggle(choice().key)}
                  >
                    {choice().label}
                  </ActionButton>
                )}
              </For>
            </div>
          </Show>
          <Show
            when={props.map?.newLabel &&
              props.connected(props.project!.sidecarId)}
          >
            <ActionButton
              class="otk-button otk-map-new"
              appearance="primary"
              label={props.map!.newLabel}
              tooltip={props.map!.newTooltip ??
                "New session - start a conversation here."}
              action={commands.control(create.commandId, props.project!, {
                target: props.project!,
                shown: () => true,
                unshown: props.map!.newUnshown ??
                  "The new session did not open.",
                recovery: props.map!.newRecovery ??
                  "Try creating a session again.",
              })}
            >
              <PlusIcon /> {props.map!.newLabel}
            </ActionButton>
          </Show>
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
          <Show
            when={!busy() || keys().length > 0 || renameKey() !== undefined}
          >
            <VirtualList
              class="otk-project-session-tree otk-sidebar-list"
              label="Task groups and sessions"
              keys={keys()}
              onRange={(keys) => {
                visibleKeys = keys;
                props.onRows?.(keys, query());
              }}
              samples={props.map
                ? [
                  { role: "session", class: "otk-map-session-sample" },
                  { role: "section", class: "otk-map-section" },
                  { role: "task", class: "otk-map-task-band" },
                ]
                : [{ role: "session", class: "otk-sidebar-row-grid" }, {
                  role: "heading",
                  class: "otk-sidebar-row-grid",
                }]}
              role={(key) =>
                byKey(key)?.row.role ?? byKey(key)?.row.kind ?? "session"}
              position={props.position}
              itemAttributes={(key) => {
                const row = byKey(key)?.row;
                return row?.kind === "session"
                  ? { "aria-posinset": row.position, "aria-setsize": row.size }
                  : { role: "presentation" };
              }}
              onPosition={(position) => {
                props.onPosition?.(position);
              }}
              pinned={renameKey() === undefined ? [] : [renameKey()!]}
              render={(key) => {
                const initial = byKey(key)!;
                const item = () => byKey(key) ?? initial;
                if (initial.row.kind === "heading") {
                  const group = initial.row.group;
                  const count = () => {
                    const row = item().row;
                    return row.kind === "heading" ? row.count ?? 0 : 0;
                  };
                  if (initial.row.role === "section") {
                    return (
                      <h2
                        class="otk-map-section"
                        data-map-role="section"
                        data-session-group={group}
                      >
                        <span>{item().row.title}</span>
                        <span class="otk-map-count">{count()}</span>
                      </h2>
                    );
                  }
                  if (initial.row.role === "task") {
                    const binding: DisclosureState = sessionMapDisclosure(
                      bind(item().target),
                      () => !!query().trim(),
                    );
                    return (
                      <BoundDisclosure
                        kind="taskHeading"
                        variant="label"
                        binding={binding}
                        flat
                        hasContent={() => item().hasChildren}
                        label={item().row.title}
                        labelContent={() => (
                          <span class="otk-map-task-name">
                            <FolderIcon class="otk-chrome-icon" />
                            <span>{item().row.title}</span>
                          </span>
                        )}
                        meta={() => (
                          <span class="otk-map-count">
                            {countLabel(count(), "session")}
                          </span>
                        )}
                        focusHome={() =>
                          focusControl(search, { preventScroll: true })}
                        layout={({ trigger, frame }) => (
                          <div
                            ref={frame}
                            class="otk-map-task-band"
                            data-map-role="task"
                            data-session-group={group}
                          >
                            {trigger()}
                            <ActionButton
                              class="otk-map-open-task"
                              label={`Open task ${item().row.title}`}
                              action={{
                                availability: () =>
                                  props.map?.onSelectTask
                                    ? { available: true }
                                    : {
                                      available: false,
                                      reason: "Task navigation is unavailable.",
                                    },
                                subscribe: () => () => {},
                                async run() {
                                  await props.map?.onSelectTask?.(group);
                                  return { kind: "shown" };
                                },
                              }}
                            >
                              Open task
                            </ActionButton>
                          </div>
                        )}
                      />
                    );
                  }
                  const found = group === "discovered";
                  const disclosure = () => item().disclosure;
                  const taskKey = group
                    ? entityKey("task", taskEntityID("task", group))
                    : undefined;
                  const status = () => lamp(entities(), taskKey);
                  const foundLamp = () => props.discoveredLamp;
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
                              fallback={
                                <StatusLight
                                  state={status()}
                                  running={lampRunning(entities(), taskKey)}
                                  dependencies={entities().isStale || !taskKey
                                    ? undefined
                                    : entities().get(taskKey)?.dependencies}
                                  unsentDrafts={entities().isStale || !taskKey
                                    ? undefined
                                    : entities().get(taskKey)?.unsentDrafts}
                                />
                              }
                            >
                              <StatusLight
                                state={lamp(foundLamp())}
                                running={lampRunning(foundLamp())}
                                dependencies={props.discoveredDependencies}
                                unsentDrafts={props.discoveredUnsentDrafts}
                              />
                            </Show>
                          </Show>
                        )}
                        sidebarMeta={() => (
                          <>
                            <SidebarTimer value={timer()} />
                          </>
                        )}
                      />
                    </h3>
                  );
                }
                return <SessionBranch item={item()} />;
              }}
            />
          </Show>
          <Show when={failed()}>
            {(feedback) => (
              <PaneState
                placement="flow"
                class="otk-project-session-empty"
                feedback={feedback()}
              />
            )}
          </Show>
          <Show when={state() === "empty" || state() === "unsupported"}>
            <PaneState placement="flow" class="otk-project-session-empty">
              <p class="otk-muted">
                {state() === "unsupported"
                  ? "This server can't list sessions"
                  : props.map
                  ? sessionMapEmptyMessage(
                    query(),
                    !props.map.filters.showClosed &&
                      props.map.counts.closedCount > 0,
                  )
                  : query().trim()
                  ? "No matching sessions"
                  : "No sessions yet"}
              </p>
              <Show when={props.map && query().trim()}>
                <ActionButton action={clearSearch}>
                  Clear search
                </ActionButton>
              </Show>
            </PaneState>
          </Show>
        </div>
        <div class="otk-session-loading-slot">
          <Show when={busy()}>
            <PaneState placement="flow">
              <ProgressStatus
                class="otk-session-loading-row"
                text={props.loadingText || "Loading sessions..."}
              />
            </PaneState>
          </Show>
        </div>
      </Show>
    </nav>
  );
}
