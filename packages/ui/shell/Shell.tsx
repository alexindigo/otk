// SPDX-License-Identifier: LGPL-3.0-only
import { bindSourceSelectionCopy, copyText } from "../clipboard.ts";
import { solidState } from "../state/binding.ts";
import {
  attentionCount,
  createDraftImages,
  createModelRecency,
  globalAttention,
} from "@otk/client";
import PaneState from "../components/PaneState.tsx";
import PaneHero from "../components/PaneHero.tsx";
import GlobalSurfaces from "../components/GlobalSurfaces.tsx";
import ProgressStatus from "../components/ProgressStatus.tsx";
import { clockText, clockTitle } from "../components/Clock.tsx";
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
  instanceLabel,
  type Preferences,
  resolveHydrationSettings,
} from "@otk/protocol";
import {
  canRenameProject,
  type CollectionState,
  CommandHub,
  type ConfirmActionOptions,
  drainCancelInstance,
  drainTargetInstance,
  FeedbackFailure,
  historyTarget,
  LOCAL_SIDECAR,
  operationFailure,
  type ProjectSelection,
  sameView,
  type Selection,
  sessionKey,
  shellTitle,
} from "@otk/client";

function ProjectLanding(props: {
  state: CollectionState | "unavailable";
  title: string;
  context: string;
  progress: string;
}) {
  return (
    <Show when={props.state !== "items"}>
      <div class="otk-welcome">
        <PaneState>
          <PaneHero
            context={props.context}
            title={props.title}
            signal={props.state === "loading" ? "loading" : "rest"}
            readout={props.state === "loading"
              ? props.progress || "Loading sessions..."
              : props.state === "unavailable"
              ? "Sessions unavailable. Reconnect or choose a different project."
              : "No sessions yet. Start a new session."}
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
import { registerSessionActionCommands } from "./commands/session-actions.ts";
import { bindDestinationRetry } from "./commands/destination-retry.ts";
import { registerCodeBlockCommands } from "../features/code-blocks.tsx";
import { registerFileCommands } from "../features/file-paths.tsx";
import { registerWorkCommands } from "../features/work.tsx";
import {
  applicationNotifications,
  operationReportsDuringStartup,
} from "./notifications.ts";
import { registerServerCommands } from "./commands/server.ts";
import { permissionNotificationDetail } from "../features/permission-notification.tsx";
import { CommandProvider } from "../keyboard/context.tsx";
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
import { ProviderSettings } from "../features/provider-settings.tsx";
import SessionView from "../components/SessionView.tsx";
import { transcriptStatus } from "../components/transcript-status.ts";
import Prompt from "../components/Prompt.tsx";
import { WaitingExecutionNotice } from "../components/ExecutionNotice.tsx";
import { ComposerFrame } from "../components/ComposerTakeovers.tsx";
import Settings from "../components/Settings.tsx";
import AdapterSettings from "../features/adapter-settings.tsx";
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
import { sessionPorts } from "./session-ports.ts";
import { bindSessionPresentation } from "../state/session-presentation.ts";
import { ShellProvider } from "./context.tsx";
import ContextMenu from "../components/ContextMenu.tsx";
import type { SessionContextTarget } from "../features/session-context.ts";
import DeletedSession from "../components/DeletedSession.tsx";
import DiscoveredPage from "../components/DiscoveredPage.tsx";
import {
  deletedFacts,
  placeInstanceStatuses,
  sessionRunning,
} from "@otk/client";
import { ProgramSigningPort, SigningSettingsPort } from "./signing.tsx";
import { TargetSettingsPort } from "./targets.tsx";
import { entityKey } from "@otk/protocol";
import { contextTarget } from "../components/context-target.ts";
import { insertChip } from "../components/prompt/model.ts";
import {
  createTerminalConnectionOwner,
  mountSignInTerminal,
} from "../terminal/connections.ts";
import { confirmAction } from "../features/dialogs.tsx";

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
  },
): import("solid-js").Element {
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
  } = createShellState({
    api: props.api,
    parts,
    tools,
    policy: props.policy,
    build: props.build,
    legacyTextSize: props.legacyTextSize,
    confirm: confirmCommand,
    forkReplyTime: clockText,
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
  const draftKey = actions.key;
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
  onCleanup(
    resources.observe({
      frame: (id, frame, accepted) => {
        if (accepted) session.receive(id, frame);
      },
      removed: session.removeServer,
    }),
  );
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
  function sessionPane() {
    if (settings()) return;
    const status = local().status;
    if (status === "setup required" || status === "login required") return;
    return pane().session;
  }
  createEffect(sessionPane, navigation.observePane);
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
  let priorSavedCount = 0;
  onCleanup(branchHistory.subscribe(() => {
    const { target } = branchHistory.state;
    const count = target ? branchHistory.finished(target).length : 0;
    if (priorSavedCount === count) return;
    priorSavedCount = count;
    commands.contextChanged();
  }));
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
  const projectProgress = (id: string) => {
    const progress = resources.progress(id);
    return progress.busy ? progress.text : "";
  };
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
    create: navigation.create,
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
  onCleanup(
    registerFileCommands(
      commands,
      (id) => sidecars.connection(id),
      resources.fileFacts,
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
              openMenu: (element) => openFileMenu?.(element),
              fail,
            },
            inbox,
            visibleCommands: resources.visibleCommands,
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
            draftImages,
            showDraft: leaveSheet,
            addToPrompt: (text, label) => {
              const command = "prompt.insert-terminal-selection";
              const args = { text, label };
              if (commands.enabled(command, undefined, args)) {
                void commands.run(command, args).catch(fail);
                return;
              }
              const write = drafts.writer(draftKey());
              write((current) =>
                insertChip(
                  current,
                  current.input.length,
                  current.input.length,
                  label,
                  { kind: "text", text },
                )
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
                                  onFollow={navigation.followMembership}
                                  taskEdit={actions.taskEdit}
                                  createOffer={navigation.createOffer}
                                  openAdapterSettings={owner.sidecarId ===
                                        LOCAL_SIDECAR && adaptersOff()
                                    ? openAdapterSettings
                                    : undefined}
                                  onCreateSession={navigation.dispatchCreate}
                                  actions={resources.taskActions(owner)}
                                />
                                <ProgressStatus
                                  class="otk-shell-progress"
                                  text={initialLoad() ||
                                      (!session.state.selection &&
                                        navigation.projectLanding() ===
                                          "loading")
                                    ? ""
                                    : (session.state.presence === "empty" &&
                                        session.state.continuity === "loading"
                                      ? ""
                                      : loadStatus()) ||
                                      projectProgress(owner.sidecarId)}
                                />
                              </>
                            )}
                          </Show>
                          <Show
                            when={pane().waiting?.id}
                            keyed
                          >
                            {(id) => {
                              // The composer ports can run during teardown.
                              // Their identity outlives this selection read.
                              const initial = pane().waiting!;
                              const { sidecarId, directory } = initial.target;
                              const key = sessionKey(sidecarId, id);
                              const pending = () => {
                                const current = pane().waiting;
                                return current?.id === id ? current : initial;
                              };
                              const unavailable = (): Promise<never> =>
                                Promise.reject(
                                  new Error(
                                    "The session has not opened yet",
                                  ),
                                );
                              return (
                                <section
                                  class="otk-waiting-session"
                                  aria-label="New session"
                                >
                                  <ComposerFrame
                                    notice={
                                      <WaitingExecutionNotice
                                        member={pending()}
                                        fact={resources.programs(
                                          pending().target.sidecarId,
                                        ).profile(pending().profile)?.fact}
                                        cancel={{
                                          availability: () => ({
                                            available: true,
                                          }),
                                          subscribe: () => () => {},
                                          run: () => {
                                            navigation.cancelCreation(initial);
                                            return Promise.resolve({
                                              kind: "shown",
                                            });
                                          },
                                        }}
                                        retry={{
                                          availability: () => ({
                                            available: true,
                                          }),
                                          subscribe: () => () => {},
                                          run: () => {
                                            navigation.retryCreation(initial);
                                            return Promise.resolve({
                                              kind: "shown",
                                            });
                                          },
                                        }}
                                      />
                                    }
                                  >
                                    <SessionProvider
                                      ports={{
                                        supports: () => false,
                                        rpc: unavailable,
                                        sessionID: () => id,
                                        directory: () =>
                                          Promise.resolve(directory),
                                        entry: () => undefined,
                                        permissions: () => [],
                                        questions: () => [],
                                        prefs: () => toggles.state.prefs,
                                        dirty: () => {},
                                        act: (action) => action(),
                                        send: unavailable,
                                        history: () => Promise.resolve([]),
                                        attachments: unavailable,
                                      }}
                                    >
                                      <Prompt
                                        owner={resources.executionOwner(
                                          sidecarId,
                                          undefined,
                                          directory,
                                        )}
                                        onOpenOwnerDrain={(owner) =>
                                          openContainerDrain(sidecarId, owner)}
                                        value={drafts.get(key)}
                                        onChange={drafts.writer(key)}
                                        connected={false}
                                        sendingUnavailable
                                        activity={() => ({
                                          running: false,
                                          unstarted: 0,
                                        })}
                                        onSubmit={unavailable}
                                        onStop={unavailable}
                                      />
                                    </SessionProvider>
                                  </ComposerFrame>
                                </section>
                              );
                            }}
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
                            when={sessionPane()}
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
                                {(owner) => (
                                  <Show
                                    when={navigation.state.discoveredPage}
                                    fallback={
                                      <ProjectLanding
                                        state={navigation.projectLanding()}
                                        context={owner.directory}
                                        progress={projectProgress(
                                          owner.sidecarId,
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
                                      collection={(query) =>
                                        resources.sessionCollection(
                                          owner,
                                          query,
                                        )}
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
                                        navigation.openSessionInTask({
                                          sidecarId: entry.sidecarId,
                                          sessionID: entry.id,
                                        })}
                                      onCreate={() => {}}
                                    />
                                  </Show>
                                )}
                              </ProjectPaneScope>
                            }
                          >
                            {(target) => {
                              const composer = navigation.composer(target);
                              const ports = sessionPorts({
                                target,
                                resources,
                                actions,
                                session,
                                guard,
                                liveClock,
                                mountDraftImageComposer: (composer) =>
                                  draftImages.mount(
                                    sessionKey(
                                      target.sidecarId,
                                      target.sessionID,
                                    ),
                                    composer,
                                  ),
                                prefs: () => toggles.state.prefs,
                                tabs: () => {
                                  const owner = project();
                                  return owner ? tabsFor(owner) : undefined;
                                },
                              });
                              const presentation = bindSessionPresentation({
                                rollback: revert,
                                history: branchHistory,
                                feedback: ports.feedback,
                                retry: () => commands.run("session.retry"),
                                failures: () => ({
                                  target: {
                                    ...target,
                                    directory: info()?.directory,
                                    label: info()?.title,
                                  },
                                  diagnostics: session.state.content.errorState,
                                  transcript: session.transcript?.state ??
                                    { messageIDs: [] },
                                  pageFailure: session.state.error,
                                  ledger: ports.ledger,
                                }),
                              });
                              return (
                                <Show
                                  when={session.state.view !== "deleted" &&
                                    session.state.catalogReady !== false}
                                  fallback={
                                    <Show when={session.state.deleted}>
                                      {(entry) => (
                                        <DeletedSession
                                          title={entry().title}
                                          ref={contextTarget(() => ({
                                            kind: "session",
                                            area: true,
                                            data: {
                                              ...target,
                                              title: entry().title,
                                              directory: entry().directory,
                                            },
                                          }))}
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
                                          recoveries={deletedRecoveries(target)}
                                          recoveryPending={deletedRecoveries(
                                              target,
                                            )
                                              .some((row) =>
                                                row.id ===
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
                                          copy={() =>
                                            void commands.run(
                                              "session.title.copy",
                                              {
                                                ...target,
                                                title: entry().title,
                                                directory: entry().directory,
                                              },
                                            ).catch(fail)}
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
                                      transcriptOverlay={
                                        <TranscriptToastSlot
                                          mount={mountTranscriptLayer}
                                        />
                                      }
                                      draftRecoveries={drafts
                                        .orphanRecoveries()}
                                      draftRecoveryDestination={draftKey()}
                                      executionOwner={resources.executionOwner(
                                        target.sidecarId,
                                        actions.selectedEntry() ?? info(),
                                        project()?.directory,
                                      )}
                                      onOpenOwnerDrain={(owner) =>
                                        openContainerDrain(
                                          target.sidecarId,
                                          owner,
                                        )}
                                      onStartOwner={(() => {
                                        const entry = actions.selectedEntry() ??
                                          info();
                                        const status = resources.executionOwner(
                                          target.sidecarId,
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
                                                target.sidecarId,
                                                "start",
                                                { instance: entry.owner! },
                                              );
                                              return { kind: "shown" as const };
                                            },
                                          }
                                          : undefined;
                                      })()}
                                      dockHost={dockHost}
                                      initialLoad={initialLoad()}
                                      presence={session.state.presence}
                                      projectLabel={project() &&
                                        resources.checkoutLabel(
                                          project()!.sidecarId,
                                          project()!.directory,
                                        )}
                                      work={work}
                                      sidecarId={target.sidecarId}
                                      revert={session.state.content.revert}
                                      rollback={revert}
                                      presentation={presentation}
                                      branchHistory={branchHistory}
                                      strip={revert.strip(
                                        session.state.content,
                                      )}
                                      busy={sessionRunning(
                                        resources.inbox(target.sidecarId)
                                          .entities,
                                        entityKey("session", target.sessionID),
                                      )}
                                      onOpenChild={(id) =>
                                        void commands.run("session.child", id)
                                          .catch(
                                            fail,
                                          )}
                                      permissions={session.state.content
                                        .permissions}
                                      prefs={toggles.state.prefs}
                                      info={info()}
                                      label={selectedSidecar()?.label ||
                                        "Server"}
                                      transcript={session.transcript}
                                      onPaintFailure={resources.connected(
                                          target.sidecarId,
                                        )
                                        ? (witness) => {
                                          const connection = sidecars
                                            .connection(target.sidecarId);
                                          if (connection.connected) {
                                            connection.send({
                                              t: "transcript.paint-failed",
                                              witness,
                                            });
                                          }
                                        }
                                        : undefined}
                                      latestPrompt={session.state.latestPrompt}
                                      continuity={session.state.continuity}
                                      usageOwner={session.usage}
                                      entry={actions.selectedEntry()}
                                      openUsage={resources.declares(
                                          target.sidecarId,
                                          "usage",
                                          target.sessionID,
                                        ) &&
                                          actions.eligibility(target).live
                                        ? (turnID) => {
                                          const turn = { ...target, turnID };
                                          const release = session.usage.retain(
                                            turn,
                                          );
                                          void session.usage.load(turn);
                                          return release;
                                        }
                                        : undefined}
                                      usageError={(turnID) =>
                                        session.usage.error({
                                          ...target,
                                          turnID,
                                        })}
                                      catalog={session.models?.state.value}
                                      loading={session.state.loading}
                                      paging={session.state.paging}
                                      exhausted={session.state.exhausted}
                                      draft={draft()}
                                      composerCollapsed={composer.collapsed()}
                                      onJoinComposer={composer.open}
                                      composerSuspended={composerSuspended(
                                        target,
                                      )}
                                      connected={resources.linked(
                                        target.sidecarId,
                                        target.sessionID,
                                      )}
                                      onOlder={() =>
                                        commands.run("session.older")}
                                      onDraft={drafts.writer(draftKey())}
                                      captureSend={(draft) =>
                                        drafts.captureSend(draftKey(), draft)}
                                      onPrompt={(
                                        parts,
                                        _mode,
                                        selection,
                                        capture,
                                        mode,
                                      ) =>
                                        actions.prompt(
                                          parts,
                                          selection,
                                          capture,
                                          mode,
                                          target,
                                        ).then(() => {})}
                                      activity={() => actions.activity(target)}
                                      deliveryVerdict={(input) =>
                                        actions.deliveryVerdict(target, input)}
                                      onStop={() => actions.stop(target)}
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
                      adapters={
                        <Show when={resources.adapterSettings(LOCAL_SIDECAR)}>
                          {(items) => (
                            <AdapterSettings
                              items={items()}
                              statuses={adapterStatuses}
                              pending={resources.pendingAdapter}
                              connected={resources.connected(LOCAL_SIDECAR)}
                              set={resources.setAdapter}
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
                                        unavailable,
                                      ) =>
                                        mountSignInTerminal(
                                          sidecars.connection(server().id),
                                          props.theme,
                                          terminal,
                                          element,
                                          unavailable,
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
                  onMore={() =>
                    void saveLayout({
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
            />
          </div>
        </ShellProvider>
      </CommandProvider>
    </>
  );
}
