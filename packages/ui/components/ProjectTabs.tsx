// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { unsettled } from "./Unsettled.tsx";
import { sessionSummary } from "@otk/client";
import {
  createInlineRename,
  createTaskPickerIntent,
  DISCOVERED_TAB,
  exactCount,
  folderName,
  lamp,
  observeLiveSeconds,
} from "@otk/client";
import "./ProjectTabs.css" with { type: "text" };
import { location, selection } from "./selection.ts";
import { nativeAttributes } from "./native-attributes.ts";
import SelectionContent from "./SelectionContent.tsx";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  type Element,
  For,
  onCleanup,
  Show,
} from "solid-js";
import TitleEditor, { TitleFeedback, TitleLabel } from "./TitleEditor.tsx";
import type {
  ContentSession,
  InboxSnapshot,
  IndexEntry,
  ModelCatalog,
  TaskRecord,
} from "@otk/protocol";
import {
  type ClientTabs,
  type ComposerCatalog,
  type CrumbRowItem,
  failureValue,
  type InboxTab,
  type MergedEntry,
  type ProjectSelection,
  type SessionRename,
  summaryMeter,
  type TaskActions,
} from "@otk/client";
import StatusLight from "./StatusLight.tsx";
import { MAX_SESSION_TITLE } from "@otk/protocol";
import EdgeTriangle from "./EdgeTriangle.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import UsageCost from "./UsageCost.tsx";
import { ChevronIcon, PlusIcon } from "./ChromeIcons.tsx";
import {
  commandHints,
  ownedAction,
  ownedCommand,
  selectionFocus,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";
import {
  chooseSessionTask,
  createTaskControls,
} from "../features/task-controls.ts";
import { countLabel } from "./tools/count.ts";
import { contextTarget } from "./context-target.ts";
import type { SessionContextTarget } from "../features/session-context.ts";
import CrumbRow from "./CrumbRow.tsx";
import type { CrumbActions, CrumbItem } from "./Crumb.tsx";
import { bindCrumbItem, currentCrumbRetry } from "./crumb-coordinator.ts";
import ProjectChip from "./ProjectChip.tsx";
import { orderInteraction } from "./order-interaction.ts";
import ChromeMeta, { MetaItem, MetaRow } from "./ChromeMeta.tsx";
import TaskPicker, {
  ADD_TO_TASK,
  AddToTaskIcon,
  MOVE_TO_TASK,
  type TaskPick,
} from "./TaskPicker.tsx";
import ActionButton from "./ActionButton.tsx";
import type { ListPickerControl } from "./ListPicker.tsx";
import { solidState } from "../state/binding.ts";
interface TaskContextTarget extends ProjectSelection {
  taskID: string;
}

/** Presentation and injected actions only. */
export default function ProjectTabs(props: {
  projectTitle?: string;
  project: ProjectSelection;
  model: ClientTabs;
  entries?: MergedEntry[];
  currentEntry?(id: string): IndexEntry | undefined;
  inbox: InboxSnapshot;
  catalog?: ComposerCatalog<ModelCatalog>;
  entry?: IndexEntry;
  eligible?(target: import("@otk/client").Selection): boolean;
  showCost?: boolean;
  session?: ContentSession;
  rename?: SessionRename;
  displayMenu?: Element;
  projectChip?: Element;
  /** Optional chrome content in its own in-flow trailing slot. */
  trailing?: Element;
  ready: boolean;
  /** Guarded navigation; its accepted route reconciles the session's owning tab. */
  onOpen(id: string): boolean;
  onEmpty(): boolean;
  onSelectTask(id: TaskRecord["id"]): Promise<void>;
  onSelectDiscovered?(page?: boolean): Promise<boolean>;
  onFollow?(target: import("@otk/client").Selection): Promise<boolean>;
  onAdded?(task: TaskRecord): void;
  taskEdit?(
    target: import("@otk/client").Selection,
  ): ReturnType<import("@otk/client").SessionActions["taskEdit"]>;
  createOffer: import("@otk/client").ShellNavigation["createOffer"];
  onCreateSession: import("@otk/client").ShellNavigation["dispatchCreate"];
  actions:
    & Pick<TaskActions, "create" | "rename" | "reorder" | "close" | "add">
    & Partial<
      Pick<TaskActions, "addToTask" | "addToNewTask" | "move" | "tabs">
    >;
}): import("solid-js").Element {
  const ports = useCommandPorts();
  const { commands } = ports;
  const report = useOperationReporter();
  const hints = commandHints(ports);
  const discoveredPageLocation = nativeAttributes(() =>
    location({ class: "otk-discovered-crumb", current: true })
  );
  const orderInput = orderInteraction(
    () => props.model.holdOrder(),
    () => props.model,
  );
  const crumbFeedbackID = createUniqueId();
  const tasks = () => props.model.tasks();
  const taskNavigation = createMemo(() => props.model.taskNavigation());
  const active = () => taskNavigation().task;
  const entry = (id: string) => props.model.entry(id);
  const select = ownedAction("tabs.select", async (tab: InboxTab) => {
    if (tab.kind === "discovered") await props.onSelectDiscovered?.();
    else await props.onSelectTask(tab.task.id);
  }, {
    arguments: {
      type: "object",
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: ["discovered", "task"] },
      },
    },
  });
  let controlOwner = props.model, controlLifetime = new AbortController();
  const controlSignal = () => {
    const owner = props.model;
    if (owner !== controlOwner) {
      controlLifetime.abort();
      controlOwner = owner;
      controlLifetime = new AbortController();
    }
    return controlLifetime.signal;
  };
  createEffect(() => props.model, () => {
    controlSignal();
  });
  onCleanup(() => controlLifetime.abort());
  const controls = createTaskControls({
    commands,
    reportOperation: report,
    get signal() {
      return controlSignal();
    },
    actions: () => props.actions,
    model: () => props.model,
    project: () => props.project,
    tasks,
    onEmpty: () => props.onEmpty(),
    onOpen: (id) =>
      props.onFollow?.({ sidecarId: props.project.sidecarId, sessionID: id }),
  });
  const run = controls.run;
  const taskAvailable = (target: TaskContextTarget) =>
    target.sidecarId === props.project.sidecarId &&
    tasks().some((task) =>
      task.id === target.taskID && task.directory === target.directory
    );
  const renameTask = (target: TaskContextTarget | undefined) =>
    controls.rename(
      target ? tasks().find((task) => task.id === target.taskID)! : undefined,
    );
  const rename = ownedAction("task.rename", renameTask, {
    arguments: {
      type: "object",
      optional: true,
      properties: {
        sidecarId: { type: "string" },
        directory: { type: "string" },
        taskID: { type: "string" },
      },
    },
    context: { kind: "task", title: () => "Rename task" },
    enabled: (_ctx, target) =>
      props.ready && (!target || taskAvailable(target)),
  });
  ownedAction("task.reorder", controls.move, {
    arguments: {
      type: "object",
      properties: {
        task: {
          type: "object",
          properties: { id: { type: "string" }, directory: { type: "string" } },
        },
        delta: { type: "number" },
      },
    },
  });
  const closeTask = (target: TaskContextTarget) =>
    controls.close(target.taskID);
  ownedAction("task.close", closeTask, {
    arguments: {
      type: "object",
      properties: {
        sidecarId: { type: "string" },
        directory: { type: "string" },
        taskID: { type: "string" },
      },
    },
    context: { kind: "task", title: () => "Close task", destructive: true },
    enabled: (_ctx, target) => props.ready && !!target && taskAvailable(target),
  });
  const invocation = createTaskPickerIntent<SessionContextTarget>(solidState);
  const action = (
    run: () => void | Promise<unknown>,
  ): import("@otk/client").ActionControl => ({
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    async run() {
      await run();
      return { kind: "shown" };
    },
  });
  let picker: ListPickerControl | undefined;
  let pickerAnchor: HTMLElement | undefined;
  let addAnchor: HTMLElement | undefined;
  const nameEditor = createInlineRename<{ id: string; title: string }>({
    factory: solidState,
    same: (a, b) => a.id === b.id,
    rename: (target, value) => props.actions.rename(target.id, value),
    failure: (error) => failureValue(error, { actionLabel: "Renaming task" }),
  });
  onCleanup(() => nameEditor.cancel());
  const edit = (target: SessionContextTarget | undefined) =>
    target?.sidecarId === props.project.sidecarId
      ? props.taskEdit?.(target)
      : undefined;
  const currentTarget = () => {
    const id = props.model.state.sessionID;
    return id ? sessionTarget(id).data : undefined;
  };
  const startPicker = (target: SessionContextTarget, trigger?: HTMLElement) => {
    const change = edit(target);
    const origin = trigger ?? pickerAnchor;
    if (!change || !origin) return;
    invocation.open(target, change.kind === "move" ? change.taskID : undefined);
    picker?.open(
      { origin, bottomLeft: origin, returnTo: trigger },
      ports.keyboard?.focusOwner.modality() === "pointer"
        ? "pointer"
        : "keyboard",
    );
  };
  for (
    const [kind, id, label] of [
      ["add", "task.add", `${ADD_TO_TASK}...`],
      ["move", "task.moveSession", MOVE_TO_TASK],
    ] as const
  ) {
    ownedCommand<SessionContextTarget | undefined>(ports, {
      id,
      title: label,
      category: "Session",
      arguments: { type: "object", optional: true },
      context: { kind: "session", order: 20 },
      enabled: (_ctx, target) =>
        props.ready && edit(target ?? currentTarget())?.kind === kind,
      run: (_ctx, target) => {
        const captured = target ?? currentTarget();
        if (captured) startPicker(captured);
      },
    });
  }
  const pickTask = (choice: TaskPick) => {
    const { target, source } = invocation.state;
    if (!target) return;
    const actions = props.actions, lifetime = controlSignal();
    const current = props.model.state.sessionID;
    const lastOnPage = !source && current === undefined &&
      props.model.state.selected?.kind === "discovered" &&
      props.model.discovered()?.count === 1;
    const follow = choice.kind === "new" ||
      target.origin !== "row" && current === target.sessionID || lastOnPage;
    const title = target.title.trim().slice(0, MAX_SESSION_TITLE) || "Session";
    const afterChoice = (task: TaskRecord | null) => {
      if (
        follow &&
        (choice.kind === "new" || props.model.state.sessionID === current)
      ) {
        if (
          choice.kind === "new" && task
        ) {
          return Promise.resolve(props.onFollow?.(target)).then((followed) => {
            if (followed && !lifetime.aborted) {
              nameEditor.start({ id: task.id, title: task.name });
            }
          });
        }
        return Promise.resolve(props.onFollow?.(target)).then(() => {});
      } else if (!task && source && current === target.sessionID) {
        return Promise.resolve(props.onFollow?.(target)).then(() => {});
      }
    };
    run(
      chooseSessionTask({
        source,
        sessionID: target.sessionID,
        title,
        destination: choice,
        actions,
        signal: lifetime,
        added: (task) => props.onAdded?.(task),
        follow: afterChoice,
      }),
      source ? "Moving session" : "Adding to task",
      source,
      target.sessionID,
    );
  };
  const sessionTarget = (id: string, origin: "tab" | "chip" = "chip") => ({
    kind: "session",
    data: {
      ...props.project,
      directory: entry(id)?.directory ?? props.project.directory,
      sessionID: id,
      origin,
      title: title(id),
    },
  });
  const taskTabs = createMemo(() => {
    const rows = props.model.taskTabs();
    return (props.actions.tabs?.(rows) ?? rows) as ReturnType<
      NonNullable<TaskActions["tabs"]>
    >;
  });
  const discovered = createMemo(() => props.model.discovered());
  const discoveredSelected = () =>
    props.model.state.selected?.kind === "discovered";
  const separateTitle = createMemo(() => {
    const model = props.model, id = model.state.sessionID;
    const current = id
      ? (props.session?.id === id
        ? props.session.title
        : model.entry(id)?.title)
      : undefined;
    // The open session's title belongs to the trail's last crumb; a
    // separate label is only for an open session outside the trail.
    if (id && taskNavigation().crumbs.some((crumb) => crumb.key === id)) {
      return undefined;
    }
    return current && model.selectedTitle() !== current ? current : undefined;
  });
  const activeTabKey = createMemo(() =>
    JSON.stringify([
      props.project.sidecarId,
      props.project.directory,
      props.model.state.selected?.kind,
      active()?.id,
    ])
  );
  const title = (id: string) =>
    props.rename?.requestedTitle?.({
      sidecarId: props.project.sidecarId,
      sessionID: id,
    }) ?? props.model.sessionTitle(id);
  const crumbCommand = `task.session.open@${createUniqueId()}`;
  ownedCommand(ports, {
    id: crumbCommand,
    title: "Open session",
    description:
      "Session breadcrumb - open this session in the conversation ancestry.",
    category: "Session",
    scope: "control",
    arguments: { type: "string" },
    // The accepted route owns selection, even for ancestors in another task.
    run: (_context, id: string) => props.onOpen(id),
  });
  const openCrumb = (id: string) =>
    commands.control(crumbCommand, id, {
      target: {
        sidecarId: props.project.sidecarId,
        sessionID: id,
        label: title(id),
      },
      // The injected navigation port reports synchronous route acceptance.
      shown: () => true,
      unshown: "The requested session did not open. Your input was kept.",
      recovery: "Resolve unsaved input and open the session again",
    });
  const openMember = (row: CrumbItem) => {
    if (!("waiting" in row)) return openCrumb(row.sessionID);
    return commands.control("session.open-pending", row.waiting.creation, {
      target: { label: row.title },
      shown: () => true,
      unshown: "The pending session did not open.",
      recovery: "Return to the task or project with the pending session",
    });
  };
  const [now, setNow] = createSignal(Date.now());
  createEffect(
    () =>
      taskNavigation().crumbs.some((item) =>
        currentCrumbRetry(item)?.next !== undefined
      ),
    (active) => {
      if (active) onCleanup(observeLiveSeconds(setNow));
    },
  );
  const crumbFace = (row: CrumbRowItem) =>
    bindCrumbItem(row, props.project, props.rename, now);
  const crumbItems = createMemo(() => taskNavigation().crumbs.map(crumbFace));
  const crumbActions: CrumbActions & {
    onVisible(keys: readonly string[]): readonly CrumbItem[];
  } = {
    onVisible: (keys) => taskNavigation().visibleCrumbs(keys).map(crumbFace),
    onOpen: openMember,
    onRename: {
      onEdit: (value) => props.rename?.edit(value),
      onCancel: () => props.rename?.cancel(),
      onCommit: (value, trigger) => props.rename?.commit(value, trigger),
    },
    onMenu: (item) => contextTarget(() => sessionTarget(item().key)),
    onFocus: (item, control) =>
      selectionFocus("crumb", () => item().current, control),
  };
  const meter = createMemo(() => summaryMeter(props.entry, props.catalog));
  const cost = () => sessionSummary(props.entry)?.cost ?? undefined;
  const shownCost = () => props.showCost === false ? undefined : cost();
  const contextRange = () =>
    countLabel(
      meter().limit!,
      "token",
      undefined,
      `${exactCount(meter().tokens!)} of ${exactCount(meter().limit!)}`,
    );
  return (
    <section
      ref={orderInput}
      class="otk-project-tabs"
      aria-label="Project tabs"
    >
      <div
        class="otk-task-strip"
        role="tablist"
        aria-label="Tasks and discovered sessions"
      >
        {props.projectChip ?? (
          <ProjectChip
            directory={props.project.directory}
            name={folderName(props.project.directory)}
          />
        )}
        <ScrollRegion
          axis="x"
          scrollbar="hidden"
          class="otk-task-list"
          paging={{
            item: ".otk-tab",
            reveal: {
              selector: '[role="tab"][aria-selected="true"]',
              get key() {
                return activeTabKey();
              },
            },
            previous: (visible, page) => (
              <EdgeTriangle
                direction="previous"
                visible={visible()}
                onClick={page}
              />
            ),
            next: (visible, page) => (
              <EdgeTriangle
                direction="next"
                visible={visible()}
                onClick={page}
              />
            ),
          }}
        >
          <For each={taskTabs()} keyed={(tab) => tab.id}>
            {(tab) => {
              const editing = () => nameEditor.state.editing?.id === tab().id;
              const paint = () =>
                unsettled(
                  tab().unsettled
                    ? {
                      settled: "var(--otk-muted, currentColor)",
                      requested: "currentColor",
                    }
                    : undefined,
                );
              let control: HTMLElement | undefined;
              const selected = () => active()?.id === tab().id;
              const bindFocus = selectionFocus("tab", selected, () =>
                editing() ? undefined : control);
              return (
                <div
                  class={["otk-tab", paint()?.class]}
                  aria-busy={paint()?.["aria-busy"]}
                  style={paint()?.style}
                  ref={[
                    bindFocus,
                    contextTarget<TaskContextTarget>(
                      () => ({
                        kind: "task",
                        data: {
                          ...props.project,
                          directory:
                            tasks().find((task) => task.id === tab().id)
                              ?.directory ?? props.project.directory,
                          taskID: tab().id,
                        },
                      }),
                    ),
                  ]}
                  data-kind={tab().kind}
                >
                  <Show
                    when={!editing()}
                    fallback={
                      <div class="otk-tab-open is-editing">
                        <TitleEditor
                          owner={nameEditor}
                          label="Rename task"
                          maxLength={MAX_SESSION_TITLE}
                        />
                      </div>
                    }
                  >
                    <button
                      ref={(node) =>
                        control = node}
                      type="button"
                      role="tab"
                      disabled={tab().placeholder}
                      {...selection({
                        class: "otk-tab-open",
                        kind: "selected",
                        selected: selected(),
                      })}
                      data-otk-selection="horizontal"
                      {...tooltip(
                        `Task ${tab().title} - switch to this task and open its session.`,
                      )}
                      aria-label={tab().title || "Session"}
                      data-tab={tab().id}
                      data-open-session={!separateTitle() && selected()
                        ? props.model.state.sessionID
                        : undefined}
                      onClick={() =>
                        run(select(tab()), "Changing session tabs", tab().id)}
                    >
                      <SelectionContent
                        class="otk-session-selection"
                        leading={
                          <StatusLight
                            small
                            dependencies={tab().dependencies}
                            state={lamp(tab().lamp)}
                          />
                        }
                      >
                        <span class="otk-tab-text">
                          <span class="otk-control-label otk-tab-title">
                            <TitleLabel>{tab().title || "Task"}</TitleLabel>
                          </span>
                        </span>
                      </SelectionContent>
                    </button>
                  </Show>
                </div>
              );
            }}
          </For>
        </ScrollRegion>
        <Show when={discovered()}>
          {(tab) => (
            <div class="otk-tab is-discovered" data-kind="discovered">
              <button
                type="button"
                role="tab"
                {...selection({
                  class: "otk-tab-open",
                  kind: "selected",
                  selected: discoveredSelected(),
                })}
                data-otk-selection="horizontal"
                data-tab={DISCOVERED_TAB}
                {...tooltip(
                  "Discovered - sessions OTK found that aren't in a task.",
                )}
                onClick={() =>
                  run(select(tab()), "Opening Discovered sessions")}
              >
                <SelectionContent
                  leading={
                    <StatusLight
                      small
                      dependencies={tab().dependencies}
                      state={lamp(tab().lamp)}
                    />
                  }
                >
                  <span class="otk-discovered-label">Discovered</span>
                  <ChromeMeta>{tab().count}</ChromeMeta>
                </SelectionContent>
              </button>
            </div>
          )}
        </Show>
        <Show when={props.ready}>
          <Show when={separateTitle()}>
            {(title) => (
              <span
                class="otk-open-session-title"
                aria-label="Open session"
                data-open-session={props.model.state.sessionID}
              >
                <span class="otk-control-label">{title()}</span>
              </span>
            )}
          </Show>
          <button
            type="button"
            class="otk-icon-button otk-task-new"
            aria-label="New task"
            {...tooltip(
              "New task - open the form to name a task in this project.",
            )}
            onClick={() => run(rename(undefined), "Opening New task")}
          >
            <PlusIcon />
          </button>
        </Show>
        <div class="otk-topbar-end">{props.displayMenu}</div>
        {props.trailing}
      </div>
      <div
        class="otk-breadcrumb-row"
        data-trail-kind={discoveredSelected() ? "discovered" : "task"}
        ref={(node) => pickerAnchor = node}
      >
        <div class="otk-crumb-primary">
          <Show when={!discoveredSelected() && props.createOffer()}>
            {(offer) => (
              <ActionButton
                class="otk-icon-button otk-new-session"
                label={offer().label}
                tooltip={hints.title("session.new", offer().label)}
                action={action(() => props.onCreateSession(offer().intent))}
                onFeedback={taskNavigation().pending
                  ? (outcome) => report(outcome.feedback)
                  : undefined}
              >
                <PlusIcon />
              </ActionButton>
            )}
          </Show>
          <Show
            when={props.ready && discoveredSelected() &&
              edit(currentTarget())?.kind === "add"}
          >
            <ActionButton
              class="otk-crumb-add"
              tooltip="Add to task - move this session and its helpers into a task."
              ref={(element) => addAnchor = element}
              action={action(() => startPicker(currentTarget()!, addAnchor))}
            >
              <AddToTaskIcon /> {ADD_TO_TASK}
            </ActionButton>
          </Show>
        </div>
        <nav class="otk-task-crumbs" aria-label="Task sessions">
          <Show when={discoveredSelected()}>
            <Show
              when={props.model.state.sessionID}
              fallback={
                <span
                  ref={discoveredPageLocation.ref}
                  {...discoveredPageLocation.attributes}
                >
                  Discovered sessions
                </span>
              }
            >
              <ActionButton
                class="otk-discovered-crumb"
                tooltip="Discovered sessions - return to the session list."
                action={action(() =>
                  run(
                    Promise.resolve(props.onSelectDiscovered?.(true)),
                    "Opening Discovered sessions",
                  )
                )}
              >
                Discovered sessions
              </ActionButton>
              <ChevronIcon />
            </Show>
          </Show>
          <CrumbRow
            items={crumbItems()}
            actions={crumbActions}
            task={taskNavigation().task?.name ?? "this project"}
            feedbackID={crumbFeedbackID}
          />
        </nav>
        <Show when={meter().tokens !== undefined || shownCost() !== undefined}>
          <MetaRow whole intrinsic class="otk-context-fit">
            <MetaItem rank={1}>
              <output
                class="otk-context-meter"
                aria-label={meter().tokens === undefined
                  ? "Session cost"
                  : props.showCost === false
                  ? "Session context"
                  : "Session context and cost"}
                title={meter().tokens === undefined
                  ? "Session cost"
                  : `${"Session context"}; latest reported context tokens; ${
                    meter().phase === "pending"
                      ? "limit pending"
                      : meter().limit === undefined
                      ? "context window unavailable"
                      : `${contextRange()}, ${
                        (meter().tokens! / meter().limit! * 100).toFixed(1)
                      }%`
                  }`}
                data-tokens={meter().tokens}
                data-cost={shownCost()}
                data-limit={meter().limit}
                data-limit-phase={meter().phase}
              >
                <Show when={meter().tokens !== undefined}>
                  <span>
                    {countLabel(
                      meter().tokens!,
                      "token",
                      undefined,
                      exactCount(meter().tokens!),
                    )}
                  </span>
                  <span
                    class="otk-context-bar"
                    role={meter().phase === "known" ? "meter" : undefined}
                    aria-label={meter().phase === "known"
                      ? "Context window used"
                      : undefined}
                    aria-valuemin={meter().phase === "known" ? 0 : undefined}
                    aria-valuemax={meter().phase === "known" ? 100 : undefined}
                    aria-valuenow={meter().fraction === undefined
                      ? undefined
                      : meter().fraction! * 100}
                    aria-valuetext={meter().phase === "known"
                      ? contextRange()
                      : undefined}
                  >
                    <Show when={meter().fraction !== undefined}>
                      <span style={{ width: `${meter().fraction! * 100}%` }} />
                    </Show>
                  </span>
                  <Show when={meter().phase === "pending"}>
                    <span>Limit pending</span>
                  </Show>
                </Show>
                <Show when={shownCost() !== undefined}>
                  <UsageCost value={shownCost()!} />
                </Show>
              </output>
            </MetaItem>
          </MetaRow>
        </Show>
      </div>
      <TaskPicker
        project={props.projectTitle ?? folderName(props.project.directory)}
        tasks={taskTabs()}
        discovered={discovered()}
        sourceTask={invocation.state.source}
        control={(value) => picker = value}
        onClose={invocation.close}
        onPick={pickTask}
      />
      <Show
        when={props.rename &&
          ((props.rename.state.invalid &&
            props.rename.state.editing?.origin === "tab" &&
            props.rename.state.editing.sidecarId === props.project.sidecarId) ||
            taskNavigation().crumbs.some((crumb) =>
              props.rename?.matches({
                sidecarId: props.project.sidecarId,
                sessionID: crumb.key,
              }, "chip")
            ))}
      >
        <div class="otk-crumb-feedback" hidden={!props.rename!.state.invalid}>
          <TitleFeedback
            owner={props.rename!}
            id={crumbFeedbackID}
          />
        </div>
      </Show>
    </section>
  );
}
