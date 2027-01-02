// SPDX-License-Identifier: LGPL-3.0-only
import { bindSourceSelectionCopy, copyText } from "../clipboard.ts";
import { solidState } from "../state/binding.ts";
import { bindOwnerDetails } from "./owner-details.ts";
import { otkMark } from "../components/brand.ts";
import {
  acquireProviderInventory,
  attentionCount,
  createDraftImages,
  createModelRecency,
  globalAttention,
} from "@otk/client";
import PaneState from "../components/PaneState.tsx";
import PaneHero from "../components/PaneHero.tsx";
import GlobalSurfaces from "../components/GlobalSurfaces.tsx";
import ProgressStatus from "../components/ProgressStatus.tsx";
import { clockText, clockTitle, localDayStart } from "../components/Clock.tsx";
import { TimeFace } from "../components/TimeText.tsx";
import { POPOVER_BLOCK_CLEARANCE } from "../components/surface/Popover.tsx";
import "./Shell.css" with { type: "text" };
import ScrollRegion from "../components/ScrollRegion.tsx";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import { Portal } from "@solidjs/web";
import {
  DEFAULT_PREFS,
  entityRequiresVisibility,
  instanceLabel,
  OTHER_PROGRAM_ID,
  type Preferences,
  randomID,
  resolveHydrationSettings,
} from "@otk/protocol";
import {
  canRenameProject,
  type ClientTabs,
  CommandHub,
  type ConfirmActionOptions,
  conversationPane,
  createSessionMapPreferences,
  type Draft,
  type DraftChange,
  drainCancelInstance,
  drainTargetInstance,
  errorFeedback,
  FeedbackFailure,
  historyTarget,
  LOCAL_SIDECAR,
  mergeRehomedSelection,
  openSessionMapSession,
  operationFailure,
  pendingCreationKey,
  projectLandingPresentation,
  type ProjectLandingState,
  projectProgramAccounts,
  type ProjectSelection,
  providerInstanceForPlace,
  sameView,
  type Selection,
  type ServerResources,
  sessionKey,
  sessionMapFilterCounts,
  shellTitle,
  taskHomeOutcome,
  taskMapReadout,
} from "@otk/client";
import type { ProviderDialogTarget } from "@otk/protocol";

function ProgramAccountsRow(props: {
  resources: ServerResources;
  serverId: string;
  scopeKey: string;
  scope: ProviderDialogTarget;
}) {
  const { resources, serverId, scopeKey, scope } = props;
  const inventory = acquireProviderInventory(
    serverId,
    scopeKey,
    resources.providerControls(serverId, scope),
    undefined,
    (listener) =>
      resources.observeProviders(serverId, listener, scope.instance),
  );
  onCleanup(inventory.release);
  return (
    <ProgramAccountsSummary
      accounts={projectProgramAccounts(
        inventory.list.state,
        inventory.tools.state,
      )}
    />
  );
}

function ProjectLanding(props: {
  state: ProjectLandingState;
  title: string;
  context: string;
  progress: string;
  ready: boolean;
  tabsModel: Pick<ClientTabs, "tasks" | "discovered">;
  onCreateTask(): Promise<unknown>;
  onOpenDiscovered(): Promise<boolean>;
}) {
  const presentation = createMemo(() =>
    projectLandingPresentation({
      state: props.state,
      progress: props.progress,
      taskCount: props.tabsModel.tasks().filter((task) => !task.closed).length,
      discoveredCount: props.tabsModel.discovered()?.count ?? 0,
    })
  );
  const createTask = ownedAction("New task", () => props.onCreateTask(), {
    enabled: () => props.ready && presentation().showCreateTaskAction,
  });
  const openTask = useCommandPorts().commands.control(
    createTask.commandId,
    undefined,
    {
      target: { directory: props.context, label: props.title },
      shown: () => true,
      unshown: "New task dialog did not open.",
      recovery: "Try creating a task again.",
    },
  );
  const open = ownedAction("Open Discovered", () => props.onOpenDiscovered(), {
    enabled: () => presentation().showDiscoveredAction,
  });
  const openDiscovered = useCommandPorts().commands.control(
    open.commandId,
    undefined,
    {
      target: { directory: props.context, label: props.title },
      shown: () => true,
      unshown: "Discovered sessions did not open.",
      recovery: "Try opening Discovered sessions again.",
    },
  );
  const showCreateTask = () =>
    props.ready && presentation().showCreateTaskAction;
  const hasAction = () =>
    showCreateTask() || presentation().showDiscoveredAction;
  return (
    <Show when={presentation().show}>
      <div class="otk-welcome">
        <PaneState>
          <PaneHero
            context={props.context}
            title={props.title}
            signal={presentation().signal}
            readout={presentation().readout}
            action={hasAction()
              ? (
                <>
                  <Show when={showCreateTask()}>
                    <ActionButton action={openTask} appearance="cta-label">
                      New task
                    </ActionButton>
                  </Show>
                  <Show when={presentation().showDiscoveredAction}>
                    <ActionButton
                      action={openDiscovered}
                      appearance={showCreateTask() ? undefined : "cta-label"}
                    >
                      Open Discovered
                    </ActionButton>
                  </Show>
                </>
              )
              : undefined}
          />
        </PaneState>
      </div>
    </Show>
  );
}
import {
  registerPreferenceCommands,
  terminalRunFailureOwned,
} from "@otk/client";
import {
  bindNewSessionShortcut,
  registerSessionCommands,
  registerSessionTargetCommands,
} from "./commands/sessions.ts";
import { registerAttentionCommands } from "./commands/attention.ts";
import { registerApprovalCommands } from "./commands/approvals.ts";
import {
  isResumeQueueAvailable,
  registerSessionActionCommands,
} from "./commands/session-actions.ts";
import { bindDestinationRetry } from "./commands/destination-retry.ts";
import { registerCodeBlockCommands } from "../features/code-blocks.tsx";
import { registerFileCommands } from "../features/file-paths.tsx";
import {
  type PluginModuleLoader,
  registerPluginPanels,
} from "../features/plugin-panels.tsx";
import { registerWorkCommands } from "../features/work.tsx";
import {
  applicationNotifications,
  operationReportsDuringStartup,
} from "./notifications.ts";
import { registerServerCommands } from "./commands/server.ts";
import { permissionNotificationDetail } from "../features/permission-notification.tsx";
import {
  CommandProvider,
  ownedAction,
  useCommandPorts,
} from "../keyboard/context.tsx";
import ActionButton from "../components/ActionButton.tsx";
import { createShellState } from "../state/shell.ts";
import { ProjectPaneScope } from "./project-pane.ts";
import { sidebarTime } from "../state/sidebar-time.ts";
import { createPanelPresentation } from "../state/panel-presentation.ts";
import { createKeyboard } from "../keyboard/dispatcher.ts";
import { focusControl } from "../keyboard/focus.ts";
import { isMacKeyboard } from "../keyboard/keys.ts";
import DisplayMenu from "../components/DisplayMenu.tsx";
import Login from "../components/Login.tsx";
import NotificationSettings from "../components/NotificationSettings.tsx";
import { paintTextSize, paintVisualPreferences } from "../features/visual.ts";
import { ProjectSettings } from "../features/projects.tsx";
import {
  ContainerTemplates,
  ProgramExecutionSettings,
} from "../features/program-container-settings.tsx";
import type { ContainerDrainDialogInput } from "../features/container-drain-dialog.tsx";
import {
  ProgramAccountsSummary,
  ProviderSettings,
} from "../features/provider-settings.tsx";
import SessionView from "../components/SessionView.tsx";
import { transcriptStatus } from "../components/transcript-status.ts";
import { WaitingExecutionNotice } from "../components/ExecutionNotice.tsx";
import Settings from "../components/Settings.tsx";
import PluginsSettings from "../features/settings/PluginsSettings.tsx";
import AdapterSettings, {
  type AdapterUnprovenInput,
} from "../features/adapter-settings.tsx";
import { adapterInstanceStatuses, noAppliedAdapters } from "@otk/client";
import Setup from "../components/Setup.tsx";
import type { ThemeEngine } from "../theme/engine.ts";
import Toasts from "../components/Toasts.tsx";
import { mountToastLayer, toastPlacement } from "./toast-placement.ts";
import VisualSettings from "../components/VisualSettings.tsx";
import PreferenceControls from "../components/PreferenceControls.tsx";
import TranscriptSettings from "../components/TranscriptSettings.tsx";
import DialogHost from "../components/DialogHost.tsx";
import ProjectInbox from "../components/ProjectInbox.tsx";
import HistoryButtons from "../components/HistoryButtons.tsx";
import { SurfaceDisclosure } from "../components/Disclosure.tsx";
import RightPanel from "../components/RightPanel.tsx";
import ProjectTabs from "../components/ProjectTabs.tsx";
import ProjectLocation from "../features/project-chip.tsx";
import {} from "../components/ChromeIcons.tsx";
import { SessionProvider } from "../registries/session.tsx";
import { useUiRegistries } from "../registries/context.tsx";
import type { ComposerDockHost } from "../registries/shell.ts";
import { createConversationPorts } from "./draft-ports.ts";
import {
  bindSessionPresentation,
  scopedBranchHistoryState,
} from "../state/session-presentation.ts";
import { ShellProvider } from "./context.tsx";
import ContextMenu from "../components/ContextMenu.tsx";
import type { SessionContextTarget } from "../features/session-context.ts";
import DeletedSession from "../components/DeletedSession.tsx";
import DiscoveredPage from "../components/DiscoveredPage.tsx";
import {
  isProjectHomeChrome,
  sessionMapCreateOffer,
  sessionMapSummary,
} from "../components/session-map-presentation.ts";
import type { TaskNameInput } from "../features/tasks.tsx";
import {
  deletedFacts,
  placeInstanceStatuses,
  sessionRunning,
} from "@otk/client";
import { ProgramSigningPort, SigningSettingsPort } from "./signing.tsx";
import { TargetSettingsPort } from "./targets.tsx";
import { entityKey } from "@otk/protocol";
import { contextTarget } from "../components/context-target.ts";
import { applyPastedText } from "../components/prompt/paste.ts";
import {
  createTerminalConnectionOwner,
  mountSignInTerminal,
} from "../terminal/connections.ts";
import { confirmAction } from "../features/dialogs.tsx";
import { shellProgressText } from "./progress-text.ts";

function TranscriptToastSlot(props: {
  mount(element: HTMLDivElement): () => void;
}) {
  let element!: HTMLDivElement;
  onSettled(() => props.mount(element));
  return (
    <div
      class={["otk-transcript-notifications", POPOVER_BLOCK_CLEARANCE]}
      ref={element}
    />
  );
}

/** Reusable application shell; web/src selects modules and the API address. */
export default function Shell(
  props: {
    theme: ThemeEngine;
    api: URL;
    policy?: import("@otk/protocol").ClientRequestPolicy;
    build?: string;
    legacyTextSize?: unknown;
    pluginModuleLoader?: PluginModuleLoader;
  },
): import("solid-js").Element {
  const mapPreferences = createSessionMapPreferences(solidState);
  const { parts, panels, tools } = useUiRegistries();
  const confirmCommand = (message: string, options?: ConfirmActionOptions) =>
    confirmAction(commands, message, options);
  const operationPort = operationReportsDuringStartup();
  const reportOperation = operationPort.report;
  const sendPort: {
    publish?: ReturnType<typeof applicationNotifications>["send"];
  } = {};
  const {
    reload,
    resources,
    session,
    drafts,
    deletedRecoveries,
    branchHistory,
    actions,
    rename,
    projectRename,
    revert,
    guard,
    navigation,
    listInteraction,
    disclosures,
    work,
    liveClock,
    toggles,
    textSize,
    interact,
    desktop,
  } = createShellState({
    api: props.api,
    parts,
    tools,
    policy: props.policy,
    build: props.build,
    legacyTextSize: props.legacyTextSize,
    confirm: confirmCommand,
    forkReplyTime: (at) => clockText(at, false, today()),
    reportOperation,
    openExecutionSettings: (target) => openProjectSettings(target),
    promptCommitted: (message) => recentModel(message),
    sendNotice: (target, id, feedback) =>
      sendPort.publish?.(target, id, feedback),
  });
  const {
    sidecars,
    inbox,
    approvals,
    entry,
    entries,
    tabs: tabsFor,
  } = resources;
  const draftKey = () => {
    const key = actions.key();
    if (key) return key;
    const waiting = navigation.pane().waiting;
    return waiting ? sessionKey(waiting.target.sidecarId, waiting.id) : "";
  };
  const draftImages = createDraftImages(
    () => draftKey() || undefined,
    solidState,
  );
  const draft = () => drafts.get(draftKey());
  const terminalConnections = createTerminalConnectionOwner();
  createEffect(
    () => sidecars.state.list.map((server) => sidecars.connection(server.id)),
    terminalConnections.update,
  );
  onCleanup(terminalConnections.stop);
  onCleanup(bindSourceSelectionCopy());
  const reportModelRecencyFailure = (cause: unknown) =>
    console.error("Recording recent models", cause);
  const recentModel = createModelRecency({
    get: () => toggles.state.prefs["models.recent"],
    set: resources.setRecentModels,
    fail: reportModelRecencyFailure,
  });
  const settings = () => navigation.state.settings;
  createEffect(
    () =>
      settings()
        ? sidecars.state.list.map((server) => ({
          id: server.id,
          version: server.connectionVersion,
          ready: resources.connected(server.id),
        }))
        : [],
    function loadSettingsStorage(servers) {
      for (const server of servers) {
        if (server.ready) void resources.storageUsage(server.id).load();
      }
    },
  );
  function adaptersOff() {
    return noAppliedAdapters(resources.adapterSettings(LOCAL_SIDECAR));
  }
  function adapterStatuses(kind: string) {
    return adapterInstanceStatuses(
      resources.server(LOCAL_SIDECAR)?.roster,
      kind,
    );
  }
  const localSigning = resources.signing(LOCAL_SIDECAR);
  const localTargets = resources.targets(LOCAL_SIDECAR);
  createEffect(
    () => settings() && resources.connected(LOCAL_SIDECAR),
    function refreshSigning(ready) {
      if (ready) void localSigning.refresh();
    },
  );
  const pane = createMemo(navigation.pane);
  const project = () => navigation.state.project;
  // Resolve the active model at the shell boundary rather than re-running
  // project identity lookup for every tab, crumb and status-light binding.
  const projectTabs = createMemo(() => {
    const owner = project();
    return owner ? tabsFor(owner) : undefined;
  });
  const { fail, openProject } = navigation;
  const target = (direction: "back" | "forward") =>
    historyTarget(
      navigation.state.history,
      direction,
      ({ sidecarId, sessionID }) => {
        const entry = resources.connected(sidecarId) &&
          resources.entry(sidecarId, sessionID);
        if (!entry) return;
        return {
          title: entry.title,
          project: resources.checkoutLabel(
            sidecarId,
            resources.projectDirectory?.(
              sidecarId,
              entry.directory,
              entry.projectID,
            ) ?? entry.directory,
          ),
          deleted: !!entry.deleted,
        };
      },
      ({ sidecarId, directory }) =>
        resources.checkoutLabel(sidecarId, directory),
    );
  const backTarget = createMemo(() => target("back"));
  const forwardTarget = createMemo(() => target("forward"));
  const [dialog, setDialog] = createSignal("");
  const now = sidebarTime(30_000);
  const today = createMemo(() => localDayStart(now()));
  const [modalLayer, setModalLayer] = createSignal<HTMLDialogElement>();
  const [transcriptLayer, setTranscriptLayer] = createSignal<HTMLDivElement>();
  const [root, setRoot] = createSignal<HTMLDivElement>();
  const [leftRail, setLeftRail] = createSignal<HTMLElement>();
  const layout = () => resources.shellLayout();
  const presentation = createPanelPresentation({ app: root, leftRail, layout });
  // Before mounting shell content, not after the first server publication.
  paintTextSize(textSize.value);
  const [size, setSize] = createSignal(textSize.value);
  onCleanup(textSize.subscribe((value) => {
    paintTextSize(value);
    setSize(value);
    presentation.measure();
  }));
  const textSizeControl = { value: size, set: textSize.set };
  const sheet = () => presentation.mode() === "sheet";
  const toastLayer = createMemo(() =>
    toastPlacement<HTMLElement>({
      root: root(),
      modal: modalLayer(),
      transcript: transcriptLayer(),
      sheet: sheet(),
    })
  );
  function mountTranscriptLayer(element: HTMLDivElement) {
    return mountToastLayer(element, setTranscriptLayer);
  }
  const panelToggleTitle = () =>
    sheet()
      ? "Back to conversation"
      : layout().rightCollapsed
      ? "Open right panel"
      : "Collapse right panel";
  const commands = new CommandHub(
    () => ({
      sidecar: session.state.selection?.sidecarId,
      session: session.state.selection?.sessionID,
      viewing: !settings(),
      dialog: dialog() || (draft().editor ? "editor" : ""),
      focus: keyboard.focus(),
    }),
    (id) => keyboard.keymap.keys(id),
    confirmCommand,
    (report) => notifications.report(report),
  );
  const keyboard = createKeyboard(commands, fail, isMacKeyboard());
  async function setAdapter(kind: string, enabled: boolean) {
    const outcome = await resources.setAdapterSetting(kind, enabled);
    if (outcome.kind !== "unproven") return;
    await commands.run("dialog.open", {
      id: "adapter-unproven-confirm",
      input: {
        kind,
        enabled,
        reason: outcome.reason,
        unproven: outcome.unproven,
        pending: () => resources.pendingAdapter(kind) !== undefined,
        confirm: () => resources.setAdapterSetting(kind, enabled, true),
      } satisfies AdapterUnprovenInput,
    });
  }
  async function openProjectSettings(
    target: ProjectSelection & { projectID?: string; nativeProjectID?: string },
    ready?: () => void,
  ) {
    const label = resources.projectLabel(target.sidecarId, target.directory);
    const settings = resources.openProjectSettings(
      { ...target, label },
      reportOperation,
    );
    const { signing } = settings;
    try {
      ready?.();
      await commands.run("dialog.open", {
        id: "project-settings",
        input: {
          sidecarId: target.sidecarId,
          name: label,
          settings,
          signing: signing && {
            get picker() {
              return signing.picker;
            },
            pick(value: import("@otk/client").SigningPickerIntent) {
              void signing.pick(value)?.catch((cause) => {
                reportOperation(operationFailure(cause, {
                  facts: {
                    actionLabel: "Saving signing key",
                    target: { ...target, label },
                  },
                }));
              });
            },
          },
          openPrograms: () => void commands.run("settings.open"),
        },
      });
      void signing?.refresh();
    } catch (cause) {
      settings.dispose();
      throw cause;
    }
  }
  function openContainerDrain(
    sidecarId: string,
    source:
      | import("@otk/client").ExecutionIndicator
      | import("@otk/protocol").ExecutionProfile,
  ) {
    const drain = source.drain;
    if (!drain) return;
    const instance = source.instance;
    const name = "key" in source
      ? instanceLabel(undefined, source)
      : source.name;
    const cancelTarget = drainCancelInstance(instance, drain);
    const providerTarget = drainTargetInstance(instance, drain);
    void commands.run("dialog.open", {
      id: "container-drain",
      input: {
        name,
        generation: source.generation,
        status: source.status,
        drain,
        liveDrain: () =>
          instance
            ? resources.programs(sidecarId).profile(instance)?.drain
            : undefined,
        connected: () => resources.connected(sidecarId),
        onOpenSettings: async () => {
          if (providerTarget) {
            resources.chooseProviderInstance(sidecarId, providerTarget);
          }
          await commands.run("settings.open");
        },
        onCancelDrain: cancelTarget
          ? async () => {
            await resources.cancelExecutionDrain(sidecarId, cancelTarget);
          }
          : undefined,
      } satisfies ContainerDrainDialogInput,
    }).catch(fail);
  }
  function openNewTask(target: ProjectSelection) {
    return commands.run("dialog.open", {
      id: "task-name",
      input: {
        key: JSON.stringify([target, undefined]),
        save: (name: string) => {
          navigation.openDraft({
            kind: "new-task",
            sidecarId: target.sidecarId,
            directory: target.directory,
            draftID: randomID(),
            name,
          });
          return Promise.resolve();
        },
      } satisfies TaskNameInput,
    });
  }
  const leaveSheet = async () => {
    if (sheet()) await commands.run("layout.panel.toggle");
  };
  let main: HTMLElement | undefined;
  let panelToggle: HTMLButtonElement | undefined;
  let sheetOrigin: HTMLElement | undefined;
  let movedToSheet = false;
  createEffect(
    () => ({ sheet: sheet(), focused: document.activeElement }),
    ({ sheet, focused }, previous) => {
      if (sheet === previous?.sheet) return;
      if (sheet) {
        sheetOrigin =
          focused instanceof HTMLElement && focused !== document.body
            ? focused
            : undefined;
        // The covered conversation and the retired rail can no longer hold focus.
        movedToSheet = !sheetOrigin || main?.contains(sheetOrigin) === true ||
          !sheetOrigin.isConnected;
        if (movedToSheet) focusControl(panelToggle, { preventScroll: true });
      } else if (previous?.sheet) {
        if (movedToSheet || document.activeElement === document.body) {
          keyboard.focusOwner.surfaceClosed(sheetOrigin, {
            preventScroll: true,
          });
        }
        sheetOrigin = undefined;
        movedToSheet = false;
      }
    },
  );
  createEffect(
    () => {
      const checkout = project(), selected = session.state.selection;
      return JSON.stringify([
        checkout?.sidecarId,
        checkout?.directory,
        selected?.sidecarId,
        selected?.sessionID,
        checkout && tabsFor(checkout).state.selected,
      ]);
    },
    (current, previous) => {
      if (previous !== undefined && current !== previous) {
        keyboard.focusOwner.navigationChanged();
      }
    },
  );
  const revealMessage = async (target: Selection, messageID: string) => {
    if (!sameView(session.state.selection, target)) {
      if (!await navigation.viewSession(target)) return;
    }
    await leaveSheet();
    // Never use the mounted reveal command for a different conversation.
    if (sameView(session.state.selection, target)) {
      await commands.run("transcript.reveal", { messageID });
    }
  };
  const notifications = applicationNotifications({
    mark: otkMark[64],
    branches: branchHistory,
    commands,
    disclosures,
    prefs: () => toggles.state.prefs,
    selection: () => session.state.selection,
    viewing: () => !settings(),
    transcript: branchHistory.viewingLive,
    connection: (id) => sidecars.connection(id),
    entry,
    entities: resources.entities,
    locate: resources.notificationLocation,
    observeEntries: resources.observeEntries,
    revealRecord: revealMessage,
  });
  operationPort.attach(notifications.report);
  sendPort.publish = notifications.send;
  createEffect(
    () =>
      toggles.state.prefs["notify.badge"]
        ? globalAttention(
          sidecars.state.list.flatMap(({ id }) =>
            resources.connected(id) ? [resources.entities(id)] : []
          ),
        )
        : 0,
    notifications.badge,
  );
  createEffect(
    () =>
      sidecars.state.list.map(({ id, label, continuity }) => ({
        id,
        label,
        continuity,
      })),
    (list) => notifications.servers(list),
  );
  onCleanup(resources.observe({
    frame: (id, frame, accepted) => {
      if (accepted) notifications.receive(id, frame);
    },
    removed: (id) => notifications.remove(id),
  }));
  onCleanup(resources.observe({
    frame: (id, frame) => {
      if (id === LOCAL_SIDECAR) toggles.receive(frame);
    },
  }));
  onCleanup(() => notifications.stop());
  createEffect(
    () =>
      [
        toggles.state.prefs,
        session.state.selection,
        settings(),
        sidecars.state.list.map((
          s,
        ) => [s.id, s.status, s.harness, approvals(s.id).state.snapshot]),
      ] as const,
    () => notifications.update(),
  );
  for (
    const command of [
      {
        id: "palette.open",
        title: "Open command palette",
        description:
          "Command search - open the searchable list of actions and navigation.",
        category: "Commands",
        dialog: "palette",
        context: { kind: "app" },
      },
      {
        id: "help.keys",
        title: "Keyboard shortcuts",
        description:
          "Keyboard shortcuts - view or change the current bindings.",
        category: "Commands",
        dialog: "keys",
      },
      {
        id: "search.open",
        title: "Search sessions & knowledge",
        description:
          "Search indexed sessions, notes, added documents and logs.",
        category: "Search",
        dialog: "knowledge-search",
      },
      {
        id: "display.open",
        title: "Display preferences",
        description:
          "Display preferences - open appearance and layout options.",
        category: "Display",
        dialog: "display",
        context: { kind: "app" },
      },
      {
        id: "theme.open",
        title: "Choose theme",
        description: "Theme - open the theme preview and selection dialog.",
        category: "Display",
        dialog: "theme",
        name: "theme",
      },
    ]
  ) {
    onCleanup(commands.register({
      ...command,
      run: () => commands.run("dialog.open", { id: command.dialog }),
    }));
  }
  createEffect(
    () =>
      [
        toggles.state.prefs.theme,
        toggles.state.prefs.systemLightTheme,
      ] as const,
    ([id, light]) =>
      props.theme.commit(
        id ?? DEFAULT_PREFS.theme,
        light ?? DEFAULT_PREFS.systemLightTheme,
      ),
  );
  createEffect(
    () => [
      toggles.state.prefs.reducedColors,
      toggles.state.prefs.animationsOff,
    ],
    () => {
      paintVisualPreferences(toggles.state.prefs);
      presentation.measure();
    },
  );
  createEffect(
    () => toggles.state.prefs.keymap,
    (value) => keyboard.keymap.setKeymap(value ?? {}),
  );
  onCleanup(
    commands.register({
      id: "history.back",
      title: "Go back",
      description:
        "Session history - return to the previous session you viewed.",
      category: "Navigation",
      availability: () =>
        backTarget().enabled
          ? { available: true }
          : { available: false, reason: backTarget().label },
      run: () => navigation.traverse("back"),
    }),
  );
  onCleanup(
    commands.register({
      id: "history.forward",
      title: "Go forward",
      description: "Session history - reopen the next session you viewed.",
      category: "Navigation",
      availability: () =>
        forwardTarget().enabled
          ? { available: true }
          : { available: false, reason: forwardTarget().label },
      run: () => navigation.traverse("forward"),
    }),
  );
  const historyControl = (direction: "back" | "forward") =>
    commands.control(`history.${direction}`, undefined, {
      target: { label: "Session history" },
      // This command resolves true only after navigation applies the browser's
      // matching entry. CommandHub rejects false before consulting this port.
      shown: () => true,
      unshown: "History navigation was declined.",
      recovery: "Try moving through history again.",
    });
  const historyBack = historyControl("back"),
    historyForward = historyControl("forward");
  const openAdapterSettings = commands.control("settings.open", undefined, {
    target: { label: "Adapter settings" },
    shown: settings,
    unshown: "Settings did not open.",
    recovery: "Try opening Settings again.",
  });
  onCleanup(
    commands.register({
      id: "settings.open",
      title: "Settings",
      description: "Settings - open the settings and server connections page.",
      category: "Connections",
      run: async () => {
        await leaveSheet();
        navigation.showSettings();
      },
    }),
  );
  onCleanup(
    commands.register({
      id: "settings.close",
      title: "Close settings",
      description: "Settings - return to the session view.",
      category: "Connections",
      run: navigation.closeSettings,
    }),
  );
  onCleanup(
    registerPreferenceCommands(commands, {
      ready: () => toggles.state.ready,
      prefs: () => toggles.state.prefs,
      set: (key, value) => {
        if (key === "models.recent") {
          return resources.setRecentModels(
            value as Preferences["models.recent"],
          ).then(() => {}, reportModelRecencyFailure);
        }
        toggles.set(key, value);
        if (key === "notify.os" && value) void notifications.os.request();
      },
    }),
  );
  const local = createMemo(() => resources.server(LOCAL_SIDECAR)!);
  const conversation = () =>
    conversationPane({ settings: settings(), status: local().status, pane });
  const sessionPane = () => conversation().session;
  const waitingPane = () => conversation().waiting;
  const conversationScope = createMemo(() => {
    const target = sessionPane();
    if (target) return navigation.scopeKeyFor(target);
    const waiting = waitingPane();
    if (waiting) return sessionKey(waiting.target.sidecarId, waiting.id);
    return undefined;
  });
  const selectedSidecar = createMemo(() =>
    resources.server(session.state.selection?.sidecarId ?? "")
  );
  // The URL is accepted before its destination is committed. Keep the outgoing
  // view mounted, but don't admit new composer input against that selection.
  const composerSuspended = (target: Selection) => {
    const pending = navigation.state.pendingSelection;
    return !!pending && (pending.sidecarId !== target.sidecarId ||
      pending.sessionID !== target.sessionID);
  };
  const info = createMemo(actions.info);
  const resumeQueueAvailableFor = (target: Selection): boolean =>
    isResumeQueueAvailable({
      live: actions.eligibility(target).live,
      connected: resources.connected(target.sidecarId),
      advertised: resources.advertised(
        target.sidecarId,
        "sessionQueue",
        target.sessionID,
      ),
      catalogReady: session.state.catalogReady !== false,
      working: actions.working(target),
      resuming: actions.resumingQueue(target),
      reverted: !!session.state.content.revert,
      child: !!info()?.parentID,
      showingLive: branchHistory.viewingLive(),
      deleted: session.state.view === "deleted" ||
        session.transcript?.state.view === "deleted",
      matchesCurrent: session.state.selection?.sidecarId === target.sidecarId &&
        session.state.selection.sessionID === target.sessionID,
      queuedInboxCount: session.transcript?.state.queuedInboxIDs.size ?? 0,
    });
  let priorSavedCount = 0;
  onCleanup(branchHistory.subscribe(() => {
    const { target } = branchHistory.state;
    const count = target ? branchHistory.finished(target).length : 0;
    if (priorSavedCount === count) return;
    priorSavedCount = count;
    commands.contextChanged();
  }));
  let priorResumeAvailable: boolean | undefined;
  createEffect(
    () => {
      const target = session.state.selection;
      return !!target && resumeQueueAvailableFor(target);
    },
    (available) => {
      if (priorResumeAvailable === available) return;
      priorResumeAvailable = available;
      commands.contextChanged();
    },
  );
  const loadStatus = () =>
    transcriptStatus({
      loading: session.state.loading,
      paging: session.state.paging,
      continuity: session.state.continuity,
      messageIDs: session.transcript?.state.messageIDs,
      transcript: session.transcript,
    });
  const initialLoad = () => {
    const target = session.state.selection;
    return target && session.state.catalogReady !== false &&
        session.state.loading && !session.state.error &&
        branchHistory.viewingLive() && session.state.presence === "unknown"
      ? loadStatus()
      : "";
  };
  const destinationLoad = navigation.destinationLoad;
  const { action: retryDestination, release: releaseDestinationRetry } =
    bindDestinationRetry(commands, navigation);
  onCleanup(releaseDestinationRetry);
  function digestFooterProgress(id: string, directory?: string) {
    const progress = resources.progress(id, directory);
    return progress.busy ? progress.text : "";
  }
  onCleanup(registerSessionActionCommands(commands, {
    archiveAvailable: (target) =>
      actions.eligibility(target).live &&
      resources.connected(target.sidecarId) &&
      resources.advertised(
        target.sidecarId,
        "sessionArchive",
        target.sessionID,
      ),
    archived: (target) =>
      resources.entry(target.sidecarId, target.sessionID)?.archived ??
        (session.state.selection?.sidecarId === target.sidecarId &&
            info()?.id === target.sessionID
          ? info()?.archived
          : undefined),
    archive: actions.archive,
    forking: (target, through) =>
      actions.pendingWrites?.(target).some(
        (change) => change.kind === "fork" && change.through === through,
      ) ?? false,
    savedCopies: (target) => branchHistory.finished(target).length,
    openSavedCopies: (target) => {
      const newest = branchHistory.finished(target)[0];
      if (!newest) return;
      const selected = session.state.selection;
      if (
        (selected?.sidecarId !== target.sidecarId ||
          selected.sessionID !== target.sessionID) &&
        !navigation.navigate(target)
      ) return;
      branchHistory.select(target);
      branchHistory.open(newest.id);
    },
    available: (target) =>
      actions.eligibility(target).live &&
      resources.connected(target.sidecarId) &&
      resources.advertised(
        target.sidecarId,
        "sessionActions",
        target.sessionID,
      ),
    rename,
    working: actions.working,
    resumeQueueAvailable: resumeQueueAvailableFor,
    resumeQueue: actions.resumeQueue,
    helpers: (target) => Math.max(0, actions.familyEntries(target).length - 1),
    attention: (target) =>
      attentionCount(
        inbox(target.sidecarId).entities,
        entityKey("session", target.sessionID),
      ),
    clearAttention: (target) =>
      inbox(target.sidecarId).clearAttention({
        scope: "subtree",
        sessionID: target.sessionID,
      }),
    remove: navigation.remove,
    current: () => {
      const target = session.state.selection, value = info();
      return target && value
        ? { ...target, title: value.title, directory: value.directory }
        : undefined;
    },
    confirmFork: navigation.confirmFork,
    revert,
    rolledBack: () => !!session.state.content.revert,
    revertAvailable: (target, capability, interrupt = false) =>
      revert.matches(target) && !target.rootID && !info()?.parentID &&
      resources.connected(target.sidecarId) &&
      resources.advertised(target.sidecarId, capability, target.sessionID) &&
      (!actions.working(target) ||
        (interrupt &&
          resources.advertised(
            target.sidecarId,
            "prompt",
            target.sessionID,
          ))) &&
      !revert.state.pending,
  }));
  onCleanup(registerAttentionCommands(commands, actions));
  onCleanup(registerApprovalCommands(commands, {
    current: (input) => {
      const target = input ?? session.state.selection;
      if (
        !target || !actions.eligibility(target).live ||
        !approvals(target.sidecarId).canEnable(target.sessionID)
      ) {
        return undefined;
      }
      const server = resources.server(target.sidecarId);
      return {
        model: approvals(target.sidecarId),
        sessionID: target.sessionID,
        connected: server?.status === "connected",
      };
    },
    beforeEnable: (target) =>
      target.model !==
        (session.state.selection &&
          approvals(session.state.selection.sidecarId)) ||
      target.sessionID !== session.state.selection?.sessionID ||
      guard.permit(
        "permissions",
        "Discard unsaved permission input before enabling auto-approve for this session and its helpers?",
      ),
  }));
  onCleanup(registerServerCommands(commands, (id) => sidecars.connection(id)));
  onCleanup(registerSessionCommands(commands, {
    available: navigation.available,
    create: navigation.createDraft,
    open: navigation.openSessionInTask,
    pending: {
      canOpen: navigation.canOpenPendingCreation,
      open: navigation.openPendingCreation,
    },
    child: navigation.openChild,
    older: () => session.older(),
    retry: () => session.refetch(),
  }));
  // Session targets share one transition-aware command owner across all views.
  onCleanup(registerSessionTargetCommands(commands, {
    current: () => session.state.selection,
    exists: (target) => !!entry(target.sidecarId, target.sessionID),
    connected: (target) => resources.connected(target.sidecarId),
    eligible: actions.eligibility,
    open: navigation.openSessionInTask,
    close: navigation.close,
    closeNested: navigation.closeNested,
    hasNested: (target) =>
      actions.familyEntries(target).some(({ id }) => id !== target.sessionID),
  }));
  onCleanup(
    registerCodeBlockCommands(commands, (id) => sidecars.connection(id)),
  );
  const folderScopeContext = (
    sidecarId: string,
    sessionID: string,
    directory?: string,
  ) => {
    const dir = directory ??
      resources.entry(sidecarId, sessionID)?.directory;
    if (!dir) return {};
    const projectName = resources.projectLabel(sidecarId, dir);
    const programID = resources.projectProgram({
      sidecarId,
      directory: dir,
    });
    const programName = programID && programID !== OTHER_PROGRAM_ID
      ? resources.programs(sidecarId).programs.find((p) => p.id === programID)
        ?.name
      : undefined;
    return { projectName, programName };
  };
  onCleanup(
    registerFileCommands(
      commands,
      (id) => sidecars.connection(id),
      resources.fileFacts,
      folderScopeContext,
      {
        renderer: (id, path) => resources.plugins(id).fileRendererFor(path),
        theme: props.theme,
      },
    ),
  );
  let openFileMenu: ((element: HTMLElement) => void) | undefined;
  onCleanup(commands.register({
    id: "session.title.copy",
    title: "Copy session title",
    category: "Session",
    arguments: { type: "object", properties: { title: { type: "string" } } },
    context: {
      kind: "session",
      order: 40,
      title: (target: SessionContextTarget) =>
        actions.eligibility(target).live ? "Copy session title" : "Copy title",
    },
    enabled: (_ctx, target?: SessionContextTarget) => !!target,
    run: (_ctx, target: SessionContextTarget) => copyText(target.title),
  }));
  const projects = createMemo(() => resources.projects(now()));
  const pluginPanels = props.pluginModuleLoader && registerPluginPanels({
    registry: panels,
    loader: props.pluginModuleLoader,
    sidecar: () => project()?.sidecarId ?? LOCAL_SIDECAR,
    connection: (id) => sidecars.connection(id),
    plugins: resources.plugins,
    selection: () => session.state.selection,
    project,
    task: () => navigation.taskNavigation.current().task,
    entry: resources.entry,
    projectLabel: resources.projectLabel,
    fileFacts: resources.fileFacts,
    commands,
  });
  onCleanup(() => pluginPanels?.dispose());
  const originalTitle = document.title;
  createEffect(
    () => {
      const selected = project();
      return shellTitle(
        info()?.title,
        selected &&
          resources.checkoutLabel(selected.sidecarId, selected.directory),
      );
    },
    (title) => {
      document.title = title;
    },
  );
  onCleanup(() => {
    document.title = originalTitle;
  });
  onSettled(() => {
    const stopNotifications = notifications.start(),
      stopKeyboard = keyboard.start(document, () => !!session.state.selection);
    const unbindPalette = keyboard.keymap.bind({
      id: "palette.open",
      command: "palette.open",
      key: "Mod+k",
      inPrompt: true,
    });
    const unbindHelp = keyboard.keymap.bind({
      id: "help.keys",
      command: "help.keys",
      key: "?",
    });
    const unbindCreateSession = bindNewSessionShortcut(keyboard.keymap);
    const unbindAuto = keyboard.keymap.bind({
      id: "permission.auto",
      command: "permission.auto",
      key: "Mod+Shift+a",
      inPrompt: true,
    });
    let live = true;
    void reload.ready.then(() => {
      if (!live) return;
      navigation.start();
      sidecars.start();
    });
    return () => {
      live = false;
      stopNotifications();
      stopKeyboard();
      unbindPalette();
      unbindHelp();
      unbindCreateSession();
      unbindAuto();
      navigation.stop();
      revert.dispose();
      session.stop();
      resources.stop();
    };
  });
  const saveLayout = resources.layout;
  const paneTarget = { projects: "otk-projects-body", panel: "otk-panel-body" };
  const panePort = (side: keyof typeof paneTarget) => ({
    get expanded() {
      return side === "projects"
        ? !layout().leftCollapsed
        : !layout().rightCollapsed;
    },
    target: paneTarget[side],
    setExpanded: () => {
      void commands.run(`layout.${side}.toggle`).catch(fail);
    },
  });
  for (const side of ["projects", "panel"] as const) {
    const collapsed = () =>
      side === "projects" ? layout().leftCollapsed : layout().rightCollapsed;
    const title = () =>
      side === "projects"
        ? (collapsed() ? "Expand projects" : "Collapse projects")
        : panelToggleTitle();
    onCleanup(commands.register({
      id: `layout.${side}.toggle`,
      title: title(),
      category: "Layout",
      context: { kind: side, title, order: 100 },
      enabled: () => toggles.state.ready,
      run: () => {
        const expanded = collapsed();
        return saveLayout(
          side === "projects"
            ? { leftCollapsed: !expanded }
            : { rightCollapsed: !expanded },
        );
      },
    }));
  }
  registerWorkCommands({ commands }, {
    work,
    panels,
    selection: () => session.state.selection,
    ready: () =>
      toggles.state.ready && !settings() && branchHistory.viewingLive() &&
      session.state.view !== "deleted",
    layout,
    saveLayout,
    panelPresentation: presentation.mode,
  });
  const dockHost = {
    connection: (id: string) => sidecars.connection(id),
    selection: () => session.state.selection,
  } satisfies ComposerDockHost;
  return (
    <>
      <CommandProvider
        commands={commands}
        keyboard={keyboard}
        reportOperation={notifications.report}
        failureOwned={(cause) =>
          resources.ownsFailure?.(cause) || terminalRunFailureOwned(cause)}
      >
        <ShellProvider
          reload={reload}
          ports={{
            ...dockHost,
            now,
            today,
            theme: props.theme,
            toggles,
            usage: session.usage,
            rename,
            projectRename,
            transcript: {
              messages: () => session.state.content.messages,
              records: () => {
                void session.state.content;
                return session.transcript;
              },
              exhausted: () => session.state.exhausted,
              paging: () => session.state.paging || session.state.loading,
              answered: () =>
                !session.state.loading && session.state.continuity === "ready",
              older: () => session.older(),
              reveal: async (messageID) => {
                const target = session.state.selection;
                await leaveSheet();
                if (target === session.state.selection) {
                  await commands.run("transcript.reveal", { messageID });
                }
              },
            },
            servers: () => sidecars.state.list,
            forms: resources.forms,
            anyDeclared: resources.anyDeclared,
            formReady: resources.formReady,
            containerTerminal: resources.containerTerminal,
            filePaths: {
              facts: resources.fileFacts,
              api: (id) => sidecars.connection(id).base,
              entry: resources.entry,
              retainSessionReference: resources.retainSessionReference,
              entities: resources.entities,
              imageScopeContext: folderScopeContext,
              openMenu: (element) => openFileMenu?.(element),
              fail,
            },
            inbox,
            visibleCommands: resources.visibleCommands,
            knowledgeSearch: resources.knowledgeSearch,
            approvals,
            reportFailure: fail,
            taskNavigation: navigation.taskNavigation.current,
            taskMembers: (id) => {
              const project = navigation.taskNavigation.follow();
              return project ? resources.tabs(project).taskMembers(id) : [];
            },
            revealMessage,
            observeIndex: resources.observeIndex,
            openProject,
            mutateProgram: resources.mutateProgram,
            draftImages,
            showDraft: leaveSheet,
            addToPrompt: (text) => {
              const command = "prompt.insert-terminal-selection";
              const args = { text };
              if (commands.enabled(command, undefined, args)) {
                return commands.run(command, args).catch(fail);
              }
              const write = drafts.writer(draftKey());
              write((current) =>
                applyPastedText(
                  current,
                  text,
                  current.input.length,
                  current.input.length,
                  toggles.state.prefs.pasteSummary,
                ).draft
              );
            },
            project,
            entries,
            entry,
            projectEntries: resources.projectEntries,
            projectLabel: resources.projectLabel,
            projectMetadata: resources.projectMetadata,
            canOpenProjectSettings: resources.canOpenProjectSettings,
            openProjectSettings,
            executionOwner: resources.executionOwner,
            openContainerDrain,
            metadataEntry: resources.metadataEntry,
            sessionCollection: resources.sessionCollection,
            holdTaskOrder: resources.holdTaskOrder,
            visibleRows: resources.visibleRows,
            projectProgress: resources.projectProgress,
            listInteraction,
            disclosures,
            work,
          }}
        >
          <div
            class="otk-app"
            ref={setRoot}
            onInput={(event) => {
              if (event.isTrusted && !settings()) interact();
            }}
            onWheel={(event) => {
              if (event.isTrusted && !settings()) interact();
            }}
            onClick={(event) => {
              if (event.isTrusted && !settings()) interact();
            }}
            onKeyDown={(event) => {
              if (event.isTrusted && !settings()) interact();
            }}
            data-left-collapsed={String(layout().leftCollapsed)}
            data-right-collapsed={String(layout().rightCollapsed)}
          >
            <ProjectInbox
              regionID={paneTarget.projects}
              ref={setLeftRail}
              disclosure={disclosures}
              collapseToggle={
                <Show when={toggles.state.ready}>
                  <SurfaceDisclosure
                    mode="pane"
                    face="left"
                    port={panePort("projects")}
                    class="otk-icon-button otk-corner otk-corner-left"
                    label={layout().leftCollapsed
                      ? "Expand projects"
                      : "Collapse projects"}
                    hint={`Projects - ${
                      layout().leftCollapsed ? "show" : "hide"
                    } the Projects column.`}
                  />
                </Show>
              }
              history={
                <HistoryButtons
                  back={backTarget()}
                  forward={forwardTarget()}
                  backAction={historyBack}
                  forwardAction={historyForward}
                  onFeedback={(outcome) => {
                    if (outcome.kind === "failed") {
                      fail(
                        new FeedbackFailure(outcome.feedback),
                      );
                    }
                  }}
                />
              }
              projects={projects()}
              duplicateName={resources.duplicateProjectName}
              projectLabel={resources.projectLabel}
              projectRename={projectRename}
              canRename={(row) =>
                canRenameProject(
                  row,
                  resources.server(row.sidecarId)?.capabilities ?? [],
                )}
              entities={resources.entities}
              programs={resources.programs}
              mutateProgram={resources.mutateProgram}
              confirmProgramDelete={(title, message, action) =>
                confirmAction(commands, message, {
                  title,
                  action,
                  destructive: true,
                })}
              servers={sidecars.state.list}
              selected={project()}
              prefs={toggles.state.prefs}
              layout={layout()}
              ready={toggles.state.ready}
              projectsReady={resources.projectsReady()}
              onOpen={openProject}
              onAttention={navigation.openAttention}
              onInactive={resources.chooseInactive}
              requestedInactive={resources.requestedInactive}
              onMove={resources.moveProject}
              onLayout={saveLayout}
            />
            <div class={["otk-stage", { "is-sheet": sheet() }]}>
              <main class="otk-main" ref={(el) => main = el} inert={sheet()}>
                <div class="otk-main-content">
                  <Show
                    when={settings()}
                    fallback={
                      <Show
                        when={local().status !== "setup required"}
                        fallback={
                          <ScrollRegion class="otk-auth-view">
                            <Setup
                              onSetup={(input) =>
                                sidecars.connection(LOCAL_SIDECAR).setup(input)}
                            />
                          </ScrollRegion>
                        }
                      >
                        <Show
                          when={local().status !== "login required"}
                          fallback={
                            <ScrollRegion class="otk-auth-view">
                              <Login
                                label={local().label}
                                authType={local().authType}
                                onLogin={(input) =>
                                  sidecars.connection(LOCAL_SIDECAR).login(
                                    input,
                                  )}
                              />
                            </ScrollRegion>
                          }
                        >
                          <Show when={project()} keyed>
                            {(owner) => (
                              <>
                                <ProjectTabs
                                  project={owner}
                                  projectTitle={resources.checkoutLabel(
                                    owner.sidecarId,
                                    owner.directory,
                                  )}
                                  projectChip={
                                    <ProjectLocation
                                      directory={owner.directory}
                                      sidecarId={owner.sidecarId}
                                      entities={resources.entities(
                                        owner.sidecarId,
                                      )}
                                      catalog={resources.declares(
                                          owner.sidecarId,
                                          "catalogs",
                                        )
                                        ? resources.directoryCatalog(
                                          owner.sidecarId,
                                          owner.directory,
                                        )
                                        : undefined}
                                    />
                                  }
                                  model={projectTabs()!}
                                  currentEntry={(id) =>
                                    resources.entry(owner.sidecarId, id)}
                                  inbox={inbox(owner.sidecarId).state.inbox}
                                  entry={actions.selectedEntry()}
                                  eligible={(target) =>
                                    actions.eligibility(target).live}
                                  catalog={session.models?.state}
                                  showCost={toggles.state.prefs.showCost}
                                  session={info()}
                                  rename={rename}
                                  displayMenu={
                                    <DisplayMenu
                                      prefs={toggles.state.prefs}
                                      ready={toggles.state.ready}
                                      onSet={(key, value) =>
                                        commands.run("prefs.set", {
                                          key,
                                          value,
                                        })}
                                    />
                                  }
                                  ready={resources.connected(owner.sidecarId)}
                                  onOpen={(id) =>
                                    navigation.requestOpen({
                                      sidecarId: owner.sidecarId,
                                      sessionID: id,
                                    })}
                                  onEmpty={navigation.projectHome}
                                  onSelectTask={(id) =>
                                    navigation.selectTask(owner, id)}
                                  onSelectDiscovered={(page) =>
                                    navigation.selectDiscovered(owner, page)}
                                  mapOpen={navigation.state.discoveredPage ===
                                    true}
                                  mapHome={isProjectHomeChrome({
                                    hasConversation: !!conversationScope(),
                                    hasProjectPane: !!pane().project,
                                    loadingProject: !!destinationLoad()
                                      ?.context,
                                    hasTask: !!navigation.taskNavigation
                                      .current().task,
                                  })}
                                  onFollow={navigation.followMembership}
                                  taskEdit={actions.taskEdit}
                                  createOffer={navigation.createOffer}
                                  openAdapterSettings={owner.sidecarId ===
                                        LOCAL_SIDECAR && adaptersOff()
                                    ? openAdapterSettings
                                    : undefined}
                                  onCreateSession={(intent) => {
                                    navigation.openDraft(intent);
                                    return Promise.resolve();
                                  }}
                                  draftTabs={navigation.taskNavigation
                                    .draftTabs?.(owner)}
                                  selectedDraftID={waitingPane()?.target
                                      .kind === "new-task"
                                    ? waitingPane()?.id
                                    : undefined}
                                  onCreateDraftTask={(name) =>
                                    navigation.openDraft({
                                      kind: "new-task",
                                      sidecarId: owner.sidecarId,
                                      directory: owner.directory,
                                      draftID: randomID(),
                                      name,
                                    })}
                                  onSelectDraft={(draft) =>
                                    navigation.openPendingCreation({
                                      sidecarId: draft.target.sidecarId,
                                      creationKey: pendingCreationKey(
                                        draft.target,
                                      ),
                                      pendingID: draft.id,
                                    })}
                                  onRenameDraft={navigation.renameDraft}
                                  onDiscardDraft={navigation.discardDraft}
                                  actions={resources.taskActions(owner)}
                                />
                                <ProgressStatus
                                  class="otk-shell-progress"
                                  text={initialLoad() ||
                                      (!session.state.selection &&
                                        navigation.projectLanding() ===
                                          "loading")
                                    ? ""
                                    : shellProgressText(
                                      !!session.state.selection,
                                      session.state.presence === "empty" &&
                                        session.state.continuity === "loading"
                                        ? ""
                                        : loadStatus(),
                                      () =>
                                        digestFooterProgress(
                                          owner.sidecarId,
                                          owner.directory,
                                        ),
                                    )}
                                />
                              </>
                            )}
                          </Show>
                          <Show when={destinationLoad()}>
                            {(load) => (
                              <div class="otk-welcome">
                                <PaneState>
                                  <PaneHero
                                    context={load().context}
                                    title={load().title}
                                    signal={load().phase === "loading"
                                      ? "loading"
                                      : "rest"}
                                    readout={load().phase === "loading"
                                      ? load().context
                                        ? "Loading sessions..."
                                        : "Loading..."
                                      : "Couldn't load this view."}
                                  />
                                  <Show when={load().phase === "unavailable"}>
                                    <ActionButton
                                      action={retryDestination}
                                      class="otk-button"
                                    >
                                      Retry
                                    </ActionButton>
                                  </Show>
                                </PaneState>
                              </div>
                            )}
                          </Show>
                          <Show
                            when={conversationScope()}
                            keyed
                            fallback={
                              <ProjectPaneScope
                                when={pane().project}
                                fallback={
                                  <Show when={pane().welcome}>
                                    <div class="otk-welcome">
                                      <PaneState>
                                        <PaneHero
                                          title="Open Terminal Kit"
                                          signal="rest"
                                          readout={adaptersOff()
                                            ? "No adapter is on yet."
                                            : "Choose a project to supervise its sessions."}
                                          action={adaptersOff()
                                            ? (
                                              <ActionButton
                                                action={openAdapterSettings}
                                                appearance="cta-label"
                                              >
                                                Open Settings
                                              </ActionButton>
                                            )
                                            : undefined}
                                        />
                                      </PaneState>
                                    </div>
                                  </Show>
                                }
                              >
                                {(owner) => {
                                  const task = () =>
                                    navigation.taskNavigation.current().task;
                                  const home = () =>
                                    taskHomeOutcome(
                                      task(),
                                      [],
                                      task()
                                        ? resources.taskSessionMap(
                                          owner,
                                          task()!.id,
                                        ).state
                                        : { tag: "unsupported" },
                                      inbox(owner.sidecarId).openedMarks(
                                        owner.directory,
                                      ),
                                      resources.entities(owner.sidecarId),
                                    );
                                  const mapSession = (id: string) => {
                                    const outcome = home();
                                    const listed = outcome.kind === "map"
                                      ? outcome.sessions.value?.find((
                                        session,
                                      ) => session.id === id)
                                      : undefined;
                                    return {
                                      ...listed,
                                      ...resources.sessionRecord?.(
                                        owner.sidecarId,
                                        id,
                                      ),
                                      ...resources.metadataEntry(
                                        owner.sidecarId,
                                        id,
                                      ),
                                      opened: inbox(owner.sidecarId)
                                        .openedMarks(owner.directory).has(id),
                                      active: entityRequiresVisibility(
                                        resources.entities(owner.sidecarId)
                                          .get(entityKey("session", id)),
                                      ),
                                    };
                                  };
                                  const mapScope = () =>
                                    JSON.stringify([
                                      owner.sidecarId,
                                      owner.directory,
                                      task()?.id ?? null,
                                    ]);
                                  const taskSessions = () => {
                                    const outcome = home();
                                    return outcome.kind === "map"
                                      ? outcome.sessions.value ?? []
                                      : [];
                                  };
                                  const emptyTask = () => {
                                    const outcome = home();
                                    return outcome.kind === "map" &&
                                      outcome.empty;
                                  };
                                  const taskCounts = () =>
                                    task()
                                      ? sessionMapFilterCounts(
                                        task()!,
                                        [task()!],
                                        taskSessions(),
                                      )
                                      : undefined;
                                  const mapFilters = () =>
                                    mapPreferences.filters(
                                      mapScope(),
                                      emptyTask(),
                                      taskCounts()?.closedCount ?? 0,
                                    );
                                  const projectMap = createMemo(() =>
                                    task()
                                      ? undefined
                                      : resources.projectSessionMapCollection(
                                        owner,
                                        "",
                                        mapFilters(),
                                      )
                                  );
                                  const filterCounts = () =>
                                    task()
                                      ? sessionMapFilterCounts(
                                        task()!,
                                        [task()!],
                                        taskSessions(),
                                        mapFilters(),
                                      )
                                      : projectMap()!.filterCounts;
                                  const mapCreate = () =>
                                    sessionMapCreateOffer(!!task());
                                  return (
                                    <Show
                                      when={navigation.state.discoveredPage ||
                                        task()}
                                      fallback={
                                        <ProjectLanding
                                          state={navigation.projectLanding()}
                                          context={owner.directory}
                                          ready={resources.connected(
                                            owner.sidecarId,
                                          )}
                                          tabsModel={tabsFor(owner)}
                                          onCreateTask={() =>
                                            openNewTask(owner)}
                                          onOpenDiscovered={() =>
                                            navigation.selectDiscovered(
                                              owner,
                                              true,
                                            )}
                                          progress={digestFooterProgress(
                                            owner.sidecarId,
                                            owner.directory,
                                          )}
                                          title={resources.checkoutLabel(
                                            owner.sidecarId,
                                            owner.directory,
                                          )}
                                        />
                                      }
                                    >
                                      <DiscoveredPage
                                        project={owner}
                                        now={now()}
                                        disclosure={disclosures}
                                        discoveredLamp={tabsFor(owner)
                                          .discovered()?.lamp}
                                        discoveredDependencies={tabsFor(owner)
                                          .discovered()?.dependencies}
                                        discoveredUnsentDrafts={tabsFor(owner)
                                          .discovered()?.unsentDrafts}
                                        readout={(query) =>
                                          task()
                                            ? taskMapReadout(
                                              home(),
                                              query,
                                              resources.taskSessionMap(
                                                owner,
                                                task()!.id,
                                              ).refresh,
                                              mapFilters(),
                                            )
                                            : resources
                                              .projectSessionMapCollection(
                                                owner,
                                                query,
                                                mapFilters(),
                                              )}
                                        map={{
                                          get title() {
                                            return task()
                                              ? task()!.name
                                              : "Session map";
                                          },
                                          get description() {
                                            return sessionMapSummary(
                                              task()?.name,
                                              emptyTask(),
                                              filterCounts().closedCount,
                                              mapFilters().showClosed,
                                            );
                                          },
                                          get filters() {
                                            return mapFilters();
                                          },
                                          get back() {
                                            return task()
                                              ? commands.control(
                                                "project.session-map",
                                                undefined,
                                                {
                                                  target: owner,
                                                  shown: () => true,
                                                  unshown:
                                                    "The project Session map did not open.",
                                                  recovery:
                                                    "Try opening the Session map again.",
                                                },
                                              )
                                              : undefined;
                                          },
                                          get counts() {
                                            return filterCounts();
                                          },
                                          onToggle: (name) =>
                                            mapPreferences.toggle(
                                              mapScope(),
                                              name,
                                              mapFilters(),
                                            ),
                                          get newLabel() {
                                            return mapCreate().label;
                                          },
                                          get newTooltip() {
                                            return mapCreate().tooltip;
                                          },
                                          get newUnshown() {
                                            return mapCreate().unshown;
                                          },
                                          get newRecovery() {
                                            return mapCreate().recovery;
                                          },
                                          session: mapSession,
                                          onSelectTask: (id) =>
                                            navigation.selectTask(owner, id),
                                        }}
                                        metadata={(id) =>
                                          resources.metadataEntry(
                                            owner.sidecarId,
                                            id,
                                          )}
                                        onRows={(keys, query) =>
                                          resources.visibleRows(
                                            owner,
                                            keys,
                                            query,
                                            "discovered",
                                          )}
                                        entry={(id) =>
                                          resources.entry(owner.sidecarId, id)}
                                        rename={rename}
                                        inbox={(id) => inbox(id).state.inbox}
                                        entities={resources.entities}
                                        connected={resources.connected}
                                        canAdd={(id) =>
                                          actions.taskEdit({
                                            sidecarId: owner.sidecarId,
                                            sessionID: id,
                                          })?.kind === "add"}
                                        onOpen={(entry) =>
                                          openSessionMapSession(
                                            {
                                              id: entry.id,
                                              archived:
                                                mapSession(entry.id).archived,
                                            },
                                            {
                                              open: (id) =>
                                                navigation.openSessionInTask({
                                                  sidecarId: owner.sidecarId,
                                                  sessionID: id,
                                                }),
                                              unarchive: (id) =>
                                                actions.archive({
                                                  sidecarId: owner.sidecarId,
                                                  sessionID: id,
                                                }, false),
                                            },
                                          )}
                                        onCreate={() => {
                                          const current = task();
                                          if (current) {
                                            navigation.openDraft({
                                              ...owner,
                                              kind: "task",
                                              taskID: current.id,
                                            });
                                            return;
                                          }
                                          return openNewTask(owner);
                                        }}
                                      />
                                    </Show>
                                  );
                                }}
                              </ProjectPaneScope>
                            }
                          >
                            {(scopeKey) => {
                              const liveTarget = () => sessionPane();
                              const rollbackTarget = () => {
                                const target = liveTarget();
                                return target && revert.matches(target)
                                  ? target
                                  : undefined;
                              };
                              const liveWaiting = () => waitingPane();
                              const ownerServer = () =>
                                liveTarget()?.sidecarId ??
                                  liveWaiting()?.target.sidecarId;
                              const executionOwner = () => {
                                const t = liveTarget();
                                if (t) {
                                  return resources.executionOwner(
                                    t.sidecarId,
                                    actions.selectedEntry() ?? info(),
                                    project()?.directory,
                                  );
                                }
                                const w = liveWaiting();
                                return w
                                  ? resources.executionOwner(
                                    w.target.sidecarId,
                                    undefined,
                                    w.target.directory,
                                  )
                                  : undefined;
                              };
                              const ownerDetails = bindOwnerDetails(
                                resources,
                                ownerServer,
                                executionOwner,
                                () => void commands.run("settings.open"),
                              );
                              const activeKey = () => {
                                const t = liveTarget();
                                if (t) {
                                  return sessionKey(t.sidecarId, t.sessionID);
                                }
                                const w = liveWaiting();
                                return w
                                  ? sessionKey(w.target.sidecarId, w.id)
                                  : scopeKey;
                              };
                              const currentDraft = () =>
                                drafts.get(activeKey());
                              const captureDraftWriter = () =>
                                drafts.writer(activeKey());
                              const writeDraft = (change: DraftChange): Draft =>
                                captureDraftWriter()(change);
                              const composer = createMemo(() => {
                                const t = liveTarget();
                                return t ? navigation.composer(t) : undefined;
                              });
                              const conversation = createConversationPorts({
                                scopeKey,
                                liveTarget,
                                liveWaiting,
                                draft: currentDraft,
                                resources,
                                actions,
                                session,
                                guard,
                                liveClock,
                                mountDraftImageComposer: (composerOwner) =>
                                  draftImages.mount(activeKey(), composerOwner),
                                prefs: () => toggles.state.prefs,
                                choosePermissionAuto: (target, choice) =>
                                  commands.run("permission.auto", {
                                    ...target,
                                    choice,
                                  }),
                                setDraftPermissionAuto:
                                  navigation.setDraftPermissionAuto,
                                tabs: () => {
                                  const owner = project();
                                  return owner ? tabsFor(owner) : undefined;
                                },
                                onDraftSend: async (
                                  waiting,
                                  input,
                                  origin,
                                  capture,
                                ) => {
                                  const issues = conversation.issues();
                                  if (issues.length) {
                                    fail(
                                      errorFeedback(issues[0], {
                                        actionLabel: "Sending prompt",
                                      }),
                                    );
                                    return {
                                      kind: "refused",
                                      reason: issues[0],
                                    };
                                  }
                                  let outcome:
                                    import("@otk/client").SendOutcome = {
                                      kind: "refused",
                                      reason: "Not sent",
                                    };
                                  await navigation.sendDraft(
                                    waiting.id,
                                    async (createdSelection) => {
                                      outcome = await actions.send(
                                        createdSelection,
                                        input,
                                        origin,
                                        capture,
                                      );
                                    },
                                    conversation.capabilities(),
                                  );
                                  return outcome;
                                },
                              });
                              const ports = conversation.ports;
                              const presentation = bindSessionPresentation({
                                target: liveTarget,
                                rollback: revert,
                                history: branchHistory,
                                get feedback() {
                                  return ports.feedback;
                                },
                                retry: () => commands.run("session.retry"),
                                failures: () => {
                                  const t = liveTarget();
                                  return {
                                    target: t
                                      ? {
                                        ...t,
                                        directory: info()?.directory,
                                        label: info()?.title,
                                      }
                                      : {
                                        sidecarId: liveWaiting()?.target
                                          .sidecarId ?? "",
                                        sessionID: liveWaiting()?.id ??
                                          scopeKey,
                                        directory: liveWaiting()?.target
                                          .directory,
                                        label: "New session",
                                      },
                                    diagnostics: t
                                      ? session.state.content.errorState
                                      : undefined,
                                    transcript: t
                                      ? session.transcript?.state ??
                                        { messageIDs: [] }
                                      : { messageIDs: [] },
                                    pageFailure: t
                                      ? session.state.error
                                      : undefined,
                                    ledger: ports.ledger,
                                  };
                                },
                              });
                              const isWaitingExecution = () => {
                                const w = liveWaiting();
                                return !!w && !liveTarget() && (
                                  w.phase === "waiting" ||
                                  w.phase === "pending" ||
                                  w.phase === "failed" ||
                                  w.phase === "ready" ||
                                  (w.phase === "creating" && !!w.reason)
                                );
                              };
                              const draftWaitingNotice = () => {
                                const w = liveWaiting();
                                if (
                                  !w || liveTarget() || !isWaitingExecution()
                                ) {
                                  return undefined;
                                }
                                return (
                                  <WaitingExecutionNotice
                                    member={w}
                                    fact={resources.programs(
                                      w.target.sidecarId,
                                    ).profile(w.profile)?.fact}
                                    cancel={{
                                      availability: () => ({
                                        available: true,
                                      }),
                                      subscribe: () => () => {},
                                      run: () => {
                                        navigation.cancelCreation(w);
                                        return Promise.resolve({
                                          kind: "shown" as const,
                                        });
                                      },
                                    }}
                                    retry={{
                                      availability: () =>
                                        w.phase === "failed"
                                          ? { available: true }
                                          : {
                                            available: false,
                                            reason:
                                              "Session creation is in progress",
                                          },
                                      subscribe: () => () => {},
                                      run: () => {
                                        navigation.retryCreation(w);
                                        return Promise.resolve({
                                          kind: "shown" as const,
                                        });
                                      },
                                    }}
                                  />
                                );
                              };
                              function draftDiscardControl():
                                | import("@otk/client").ActionControl
                                | undefined {
                                const w = liveWaiting();
                                if (w?.phase !== "draft" || liveTarget()) {
                                  return;
                                }
                                return {
                                  availability: () => ({ available: true }),
                                  subscribe: () => () => {},
                                  run: async () => {
                                    const removed = await navigation
                                      .discardDraft(w.id);
                                    return {
                                      kind: removed ? "shown" : "superseded",
                                    };
                                  },
                                };
                              }
                              function draftSendingUnavailable() {
                                const w = liveWaiting();
                                if (!w || liveTarget()) return;
                                if (w.phase === "failed") {
                                  return w.reason ??
                                    "Retry session creation before sending.";
                                }
                                if (w.phase !== "draft") {
                                  return w.reason ??
                                    "Session creation is in progress.";
                                }
                                return conversation.issues()[0];
                              }
                              return (
                                <Show
                                  when={!liveTarget() ||
                                    (session.state.view !== "deleted" &&
                                      session.state.catalogReady !== false)}
                                  fallback={
                                    <Show
                                      when={liveTarget() &&
                                        session.state.deleted}
                                    >
                                      {(entry) => (
                                        <DeletedSession
                                          title={entry().title}
                                          ref={contextTarget(() => {
                                            const t = liveTarget();
                                            return t
                                              ? {
                                                kind: "session",
                                                area: true,
                                                data: {
                                                  ...t,
                                                  title: entry().title,
                                                  directory: entry().directory,
                                                },
                                              }
                                              : undefined;
                                          })}
                                          notice={
                                            <>
                                              {entry().deleted?.how === "otk"
                                                ? "Deleted through OTK"
                                                : "Deleted from the agent service"}
                                              {" on "}
                                              <TimeFace
                                                datetime={new Date(
                                                  entry().deleted!.at,
                                                ).toISOString()}
                                              >
                                                {clockTitle(
                                                  entry().deleted!.at,
                                                )}
                                              </TimeFace>
                                            </>
                                          }
                                          facts={deletedFacts(
                                            entry(),
                                            toggles.state.prefs.showCost,
                                            clockTitle,
                                          )}
                                          retained={guard.retained()}
                                          draft={draft()}
                                          recoveries={(() => {
                                            const t = liveTarget();
                                            return t
                                              ? deletedRecoveries(t)
                                              : [];
                                          })()}
                                          recoveryPending={(() => {
                                              const t = liveTarget();
                                              return t
                                                ? deletedRecoveries(t)
                                                : [];
                                            })()
                                              .some((row) => row.id ===
                                                navigation.state
                                                  .recoveringPrompt
                                              )
                                            ? {
                                              cancel: navigation
                                                .cancelDeletedRecovery,
                                            }
                                            : undefined}
                                          draftNotice={draft().input ||
                                              draft().chips.length ||
                                              draft().editor
                                            ? "Your unsent draft is retained. This session can no longer receive messages."
                                            : undefined}
                                          copy={() => {
                                            const t = liveTarget();
                                            if (!t) return;
                                            void commands.run(
                                              "session.title.copy",
                                              {
                                                ...t,
                                                title: entry().title,
                                                directory: entry().directory,
                                              },
                                            ).catch(fail);
                                          }}
                                          close={() =>
                                            void commands.run("session.close")
                                              .catch(
                                                fail,
                                              )}
                                        />
                                      )}
                                    </Show>
                                  }
                                >
                                  <SessionProvider ports={ports}>
                                    <SessionView
                                      isDraft={!liveTarget() && !!liveWaiting()}
                                      waitingExecution={isWaitingExecution()}
                                      waitingNotice={draftWaitingNotice()}
                                      discardDraft={draftDiscardControl()}
                                      sendingUnavailable={draftSendingUnavailable()}
                                      canEnqueue={!!liveTarget() &&
                                        !actions.selectedEntry()?.deleted &&
                                        !draftSendingUnavailable()}
                                      transcriptOverlay={liveTarget()
                                        ? (
                                          <TranscriptToastSlot
                                            mount={mountTranscriptLayer}
                                          />
                                        )
                                        : undefined}
                                      draftRecoveries={drafts
                                        .orphanRecoveries()}
                                      draftRecoveryDestination={activeKey()}
                                      executionOwner={executionOwner()}
                                      ownerDetails={ownerDetails.details}
                                      onManageOwnerProviders={ownerDetails
                                        .manage()}
                                      onOpenOwnerDrain={(owner) => {
                                        const sid = liveTarget()?.sidecarId ??
                                          liveWaiting()?.target.sidecarId;
                                        if (sid) openContainerDrain(sid, owner);
                                      }}
                                      onStartOwner={(() => {
                                        const t = liveTarget();
                                        if (!t) return undefined;
                                        const entry = actions.selectedEntry() ??
                                          info();
                                        const status = resources.executionOwner(
                                          t.sidecarId,
                                          entry,
                                        )?.status;
                                        return entry?.owner &&
                                            status === "stopped"
                                          ? {
                                            availability: () => ({
                                              available: true,
                                            }),
                                            subscribe: () => () => {},
                                            run: async () => {
                                              await resources.controlExecution(
                                                t.sidecarId,
                                                "start",
                                                { instance: entry.owner! },
                                              );
                                              return { kind: "shown" as const };
                                            },
                                          }
                                          : undefined;
                                      })()}
                                      dockHost={dockHost}
                                      initialLoad={liveTarget()
                                        ? initialLoad()
                                        : undefined}
                                      presence={liveTarget()
                                        ? session.state.presence
                                        : "empty"}
                                      projectLabel={project() &&
                                        resources.checkoutLabel(
                                          project()!.sidecarId,
                                          project()!.directory,
                                        )}
                                      work={work}
                                      sidecarId={liveTarget()?.sidecarId ??
                                        liveWaiting()?.target.sidecarId}
                                      revert={rollbackTarget()
                                        ? session.state.content.revert
                                        : null}
                                      rollback={rollbackTarget()
                                        ? revert
                                        : undefined}
                                      presentation={presentation}
                                      branchHistory={scopedBranchHistoryState(
                                          liveTarget(),
                                          branchHistory,
                                        )
                                        ? branchHistory
                                        : undefined}
                                      strip={rollbackTarget()
                                        ? revert.strip(session.state.content)
                                        : undefined}
                                      busy={(() => {
                                        const t = liveTarget();
                                        return t
                                          ? sessionRunning(
                                            resources.inbox(t.sidecarId)
                                              .entities,
                                            entityKey("session", t.sessionID),
                                          )
                                          : false;
                                      })()}
                                      resumingQueue={(() => {
                                        const t = liveTarget();
                                        return t
                                          ? actions.resumingQueue(t)
                                          : false;
                                      })()}
                                      onOpenChild={(id) =>
                                        void commands.run("session.child", id)
                                          .catch(
                                            fail,
                                          )}
                                      permissions={liveTarget()
                                        ? session.state.content.permissions
                                        : []}
                                      prefs={toggles.state.prefs}
                                      info={liveTarget() ? info() : undefined}
                                      label={selectedSidecar()?.label ||
                                        resources.server(
                                          liveWaiting()?.target.sidecarId ??
                                            "",
                                        )?.label ||
                                        "Server"}
                                      transcript={liveTarget()
                                        ? session.transcript
                                        : undefined}
                                      onPaintFailure={(() => {
                                        const t = liveTarget();
                                        return t &&
                                            resources.connected(t.sidecarId)
                                          ? (witness) => {
                                            const current = liveTarget();
                                            if (!current) return;
                                            const connection = sidecars
                                              .connection(current.sidecarId);
                                            if (connection.connected) {
                                              connection.send({
                                                t: "transcript.paint-failed",
                                                witness,
                                              });
                                            }
                                          }
                                          : undefined;
                                      })()}
                                      latestPrompt={liveTarget()
                                        ? session.state.latestPrompt
                                        : undefined}
                                      sessionSelectionPending={!!liveTarget() &&
                                        !info() &&
                                        session.state.continuity !== "missing"}
                                      continuity={liveTarget()
                                        ? session.state.continuity
                                        : "ready"}
                                      usageOwner={liveTarget()
                                        ? session.usage
                                        : undefined}
                                      entry={liveTarget()
                                        ? actions.selectedEntry()
                                        : undefined}
                                      openUsage={(() => {
                                        const t = liveTarget();
                                        return t &&
                                            resources.declares(
                                              t.sidecarId,
                                              "usage",
                                              t.sessionID,
                                            ) &&
                                            actions.eligibility(t).live
                                          ? (turnID) => {
                                            const current = liveTarget();
                                            if (!current) return () => {};
                                            const turn = {
                                              ...current,
                                              turnID,
                                            };
                                            const release = session.usage
                                              .retain(turn);
                                            void session.usage.load(turn);
                                            return release;
                                          }
                                          : undefined;
                                      })()}
                                      usageError={(turnID) => {
                                        const t = liveTarget();
                                        return t
                                          ? session.usage.error({
                                            ...t,
                                            turnID,
                                          })
                                          : undefined;
                                      }}
                                      catalog={liveTarget()
                                        ? session.models?.state.value
                                        : undefined}
                                      loading={liveTarget()
                                        ? session.state.loading
                                        : false}
                                      paging={liveTarget()
                                        ? session.state.paging
                                        : false}
                                      exhausted={liveTarget()
                                        ? session.state.exhausted
                                        : true}
                                      draft={currentDraft()}
                                      composerCollapsed={composer()
                                        ?.collapsed() ?? false}
                                      onJoinComposer={() => composer()?.open()}
                                      composerSuspended={(() => {
                                        const t = liveTarget();
                                        return t ? composerSuspended(t) : false;
                                      })()}
                                      connected={(() => {
                                        const t = liveTarget();
                                        if (t) {
                                          return resources.linked(
                                            t.sidecarId,
                                            t.sessionID,
                                          );
                                        }
                                        const w = liveWaiting();
                                        return w
                                          ? resources.connected(
                                            w.target.sidecarId,
                                          )
                                          : false;
                                      })()}
                                      onOlder={() =>
                                        commands.run("session.older")}
                                      onDraft={writeDraft}
                                      captureDraftWriter={captureDraftWriter}
                                      captureSend={(value) =>
                                        drafts.captureSend(activeKey(), value)}
                                      onPrompt={async (
                                        parts,
                                        _mode,
                                        selection,
                                        capture,
                                        mode,
                                      ) => {
                                        const t = liveTarget();
                                        if (t) {
                                          await actions.prompt(
                                            parts,
                                            selection,
                                            capture,
                                            mode,
                                            t,
                                          );
                                          return;
                                        }
                                        const w = liveWaiting();
                                        if (!w) return;
                                        const issues = conversation.issues();
                                        if (issues.length) {
                                          fail(
                                            errorFeedback(issues[0], {
                                              actionLabel: "Sending prompt",
                                            }),
                                          );
                                          return;
                                        }
                                        await navigation.sendDraft(
                                          w.id,
                                          async (
                                            createdSelection,
                                            rehomedDraft,
                                          ) => {
                                            await actions.prompt(
                                              parts,
                                              mergeRehomedSelection(
                                                selection,
                                                rehomedDraft,
                                              ),
                                              capture,
                                              mode,
                                              createdSelection,
                                            );
                                          },
                                          conversation.capabilities(),
                                        );
                                      }}
                                      activity={() => {
                                        const t = liveTarget();
                                        return t
                                          ? actions.activity(t)
                                          : { running: false, unstarted: 0 };
                                      }}
                                      deliveryVerdict={(input) => {
                                        const t = liveTarget();
                                        if (t) {
                                          return actions.deliveryVerdict(
                                            t,
                                            input,
                                          );
                                        }
                                        const w = liveWaiting();
                                        return {
                                          target: {
                                            sidecarId: w?.target.sidecarId ??
                                              "",
                                            sessionID: w?.id ?? scopeKey,
                                          },
                                          steer: {
                                            visible: false,
                                            available: false,
                                            reason: "No active turn to steer",
                                            label: "Steer",
                                            tooltip: "Steer current run",
                                          },
                                        };
                                      }}
                                      onStop={(mode) => {
                                        const t = liveTarget();
                                        if (t) return actions.stop(t, mode);
                                        return Promise.resolve();
                                      }}
                                    />
                                  </SessionProvider>
                                </Show>
                              );
                            }}
                          </Show>
                        </Show>
                      </Show>
                    }
                  >
                    <Settings
                      plugins={
                        <PluginsSettings
                          owner={resources.plugins(
                            selectedSidecar()?.id ?? LOCAL_SIDECAR,
                          )}
                          server={selectedSidecar()?.label ?? "Local server"}
                        />
                      }
                      adapters={
                        <Show when={resources.adapterSettings(LOCAL_SIDECAR)}>
                          {(items) => (
                            <AdapterSettings
                              items={items()}
                              statuses={adapterStatuses}
                              pending={resources.pendingAdapter}
                              connected={resources.connected(LOCAL_SIDECAR)}
                              set={setAdapter}
                            />
                          )}
                        </Show>
                      }
                      appearance={
                        <>
                          <VisualSettings
                            textSize={textSizeControl}
                            prefs={toggles.state.prefs}
                            ready={toggles.state.ready}
                            onSet={(key, value) =>
                              commands.run("prefs.set", { key, value })}
                          />
                          <ProjectSettings
                            programs={resources.programs}
                            chooseAuto={resources.chooseAutoPrograms}
                            requestedAuto={resources.requestedAutoPrograms}
                            chooseTemplates={resources.chooseTemplates}
                            requestedTemplates={resources.requestedTemplates}
                          />
                          <Show
                            when={resources.programs(LOCAL_SIDECAR)
                              .containerSettings}
                          >
                            {(settings) => (
                              <>
                                <ProgramExecutionSettings
                                  programs={resources.programs(LOCAL_SIDECAR)}
                                  accounts={(place) => {
                                    const server = sidecars.state.list.find((
                                      server,
                                    ) => server.id === LOCAL_SIDECAR);
                                    const instance = providerInstanceForPlace(
                                      server?.roster?.instances,
                                      place,
                                    );
                                    const target = instance &&
                                      resources.providerTarget(
                                        LOCAL_SIDECAR,
                                        undefined,
                                        instance.id,
                                      );
                                    if (!target) return;
                                    return (
                                      <Show when={target.key} keyed>
                                        {(scopeKey) => (
                                          <ProgramAccountsRow
                                            resources={resources}
                                            serverId={LOCAL_SIDECAR}
                                            scopeKey={scopeKey}
                                            scope={target.scope}
                                          />
                                        )}
                                      </Show>
                                    );
                                  }}
                                  instances={function instances(place) {
                                    const server = sidecars.state.list.find((
                                      server,
                                    ) => server.id === LOCAL_SIDECAR);
                                    return placeInstanceStatuses(
                                      server?.roster,
                                      place,
                                    );
                                  }}
                                  signing={(programID) => (
                                    <ProgramSigningPort
                                      owner={localSigning}
                                      programID={programID}
                                      fail={fail}
                                    />
                                  )}
                                  templates={settings().templates}
                                  connected={resources.connected(LOCAL_SIDECAR)}
                                  showStatus={(sidecars.state.list.find((
                                    server,
                                  ) => server.id === LOCAL_SIDECAR)?.roster
                                    ?.instances.length ?? 0) > 1}
                                  requested={(scope) =>
                                    resources.requestedExecution(
                                      LOCAL_SIDECAR,
                                      scope,
                                    )}
                                  onChange={(setting) =>
                                    resources.chooseExecution(
                                      LOCAL_SIDECAR,
                                      setting,
                                    )}
                                  onAction={(action, target) =>
                                    resources.controlExecution(
                                      LOCAL_SIDECAR,
                                      action,
                                      target,
                                    )}
                                  onApplyTemplate={(instance) =>
                                    resources.applyExecutionTemplate(
                                      LOCAL_SIDECAR,
                                      instance,
                                    )}
                                  onUpgrade={async (instance) => {
                                    await resources.upgradeExecutionContainer(
                                      LOCAL_SIDECAR,
                                      instance,
                                    );
                                  }}
                                  onDrain={async (instance) => {
                                    await resources.drainExecutionContainer(
                                      LOCAL_SIDECAR,
                                      instance,
                                    );
                                  }}
                                  onCancelDrain={(instance) =>
                                    resources.cancelExecutionDrain(
                                      LOCAL_SIDECAR,
                                      instance,
                                    )}
                                  onOpenDrain={(profile) =>
                                    openContainerDrain(LOCAL_SIDECAR, profile)}
                                  onProject={(project) => {
                                    if (!project.directory) {
                                      return;
                                    }
                                    void openProjectSettings({
                                      sidecarId: LOCAL_SIDECAR,
                                      directory: project.directory,
                                      projectID: project.scope.id,
                                    }).catch(fail);
                                  }}
                                />
                                <ContainerTemplates
                                  templates={settings().templates}
                                  programs={resources.programs(LOCAL_SIDECAR)}
                                  connected={resources.connected(LOCAL_SIDECAR)}
                                />
                              </>
                            )}
                          </Show>
                          <For
                            each={sidecars.state.list}
                            keyed={(server) => server.id}
                          >
                            {(server) => {
                              const provider = () =>
                                resources.providerTarget(
                                  server().id,
                                  session.state.selection,
                                );
                              return (
                                <Show
                                  when={provider()}
                                >
                                  {(target) => (
                                    <ProviderSettings
                                      serverId={server().id}
                                      target={target()}
                                      choose={(instance) =>
                                        resources.chooseProviderInstance(
                                          server().id,
                                          instance,
                                        )}
                                      controls={(scope, unavailable) =>
                                        resources.providerControls(
                                          server().id,
                                          scope,
                                          unavailable,
                                        )}
                                      label={server().label}
                                      mountTerminal={(
                                        terminal,
                                        element,
                                        onState,
                                      ) =>
                                        mountSignInTerminal(
                                          sidecars.connection(server().id),
                                          props.theme,
                                          terminal,
                                          element,
                                          onState,
                                        )}
                                      directory={project()?.sidecarId ===
                                          server().id
                                        ? actions.selectedEntry()
                                          ?.directory ??
                                          project()?.directory
                                        : undefined}
                                      observe={(listener, instance) =>
                                        resources.observeProviders(
                                          server().id,
                                          listener,
                                          instance,
                                        )}
                                    />
                                  )}
                                </Show>
                              );
                            }}
                          </For>
                        </>
                      }
                      notifications={
                        <NotificationSettings
                          prefs={toggles.state.prefs}
                          ready={toggles.state.ready}
                          browser={notifications.os}
                          onSet={(key, value) =>
                            commands.run("prefs.set", { key, value })}
                        />
                      }
                      composer={
                        <PreferenceControls
                          group="composer"
                          prefs={toggles.state.prefs}
                          ready={toggles.state.ready}
                          onSet={(key, value) =>
                            commands.run("prefs.set", { key, value })}
                        />
                      }
                      transcript={
                        <TranscriptSettings
                          prefs={toggles.state.prefs}
                          ready={toggles.state.ready}
                          onSet={(key, value) =>
                            commands.run("prefs.set", { key, value })}
                        />
                      }
                      hydration={{
                        value: resolveHydrationSettings(
                          sidecars.connection(LOCAL_SIDECAR)?.hydrationSettings,
                          toggles.state.prefs,
                        ),
                        onSave: async (next) => {
                          await commands.run("prefs.set", {
                            key: "hydrationRecentSessionsPerProject",
                            value: next.recentSessionsPerProject,
                          });
                          await commands.run("prefs.set", {
                            key: "hydrationTasksPageSize",
                            value: next.tasksPageSize,
                          });
                        },
                      }}
                      targets={
                        <TargetSettingsPort owner={localTargets} fail={fail} />
                      }
                      signing={
                        <SigningSettingsPort owner={localSigning} fail={fail} />
                      }
                      sidecars={sidecars.state.list}
                      storageUsage={(id) => resources.storageUsage(id).state}
                      onRefreshStorage={(id) =>
                        void resources.storageUsage(id).refresh()}
                      discovery={sidecars.state.discovery}
                      addition={sidecars.state.addition}
                      onEditAdd={sidecars.editAdd}
                      onCancelAdd={sidecars.cancelAdd}
                      onAdd={async (url, label) => {
                        await resources.add(url, label);
                      }}
                      onRemove={(id) => navigation.removeServer(id)}
                      onLogin={(id, input) =>
                        sidecars.connection(id).login(input)}
                      onSetup={(input) =>
                        sidecars.connection(LOCAL_SIDECAR).setup(input)}
                      onClose={() => void commands.run("settings.close")}
                    />
                  </Show>
                  <GlobalSurfaces available={resources.anyDeclared} />
                </div>
              </main>
              <RightPanel
                regionID={paneTarget.panel}
                presentation={presentation.mode()}
                collapseToggle={
                  <Show when={toggles.state.controlsReady}>
                    <SurfaceDisclosure
                      ref={(el) => panelToggle = el}
                      mode="pane"
                      disabled={!toggles.state.ready}
                      face={sheet() ? "back" : "right"}
                      port={panePort("panel")}
                      class={`otk-corner otk-corner-right otk-panel-collapse ${
                        sheet() ? "otk-corner-back" : "otk-icon-button"
                      }`}
                      label={panelToggleTitle()}
                      hint={`${panelToggleTitle()} - ${
                        layout().rightCollapsed
                          ? "show the right panel"
                          : "return to the main session view"
                      }.`}
                    />
                  </Show>
                }
                layout={layout()}
                ready={toggles.state.ready}
                controlsReady={toggles.state.controlsReady}
                viewState={pluginPanels?.viewState}
                supports={(capability) =>
                  resources.advertised(project()?.sidecarId ?? "", capability)}
                onLayout={saveLayout}
              />
            </div>
            <Show when={root()}>
              <Portal mount={toastLayer().mount}>
                <Toasts
                  model={notifications.toast}
                  placement={toastLayer().placement}
                  server={(id) =>
                    sidecars.state.list.find((entry) => entry.id === id)}
                  entities={resources.entities}
                  detail={permissionNotificationDetail}
                  onMore={() => void saveLayout({
                    rightCollapsed: false,
                    rightView: "sessions",
                  })
                    .catch(fail)}
                />
              </Portal>
            </Show>
            <DialogHost onChange={setDialog} onModal={setModalLayer} />
            <ContextMenu
              root={root()!}
              control={(openFor) => openFileMenu = openFor}
              openLink={desktop?.open}
            />
          </div>
        </ShellProvider>
      </CommandProvider>
    </>
  );
}
