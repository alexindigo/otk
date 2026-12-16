// SPDX-License-Identifier: LGPL-3.0-only
import {
  createState,
  type FailureValue,
  failureValue,
  FeedbackFailure,
  operationFailure,
  type OperationReportPort,
  SessionTerminals,
  type SidecarConnection,
  type StateFactory,
  TERMINAL_RUN_LABEL,
  type TerminalAttachment,
  type TerminalBox,
  type TerminalRunTarget,
  TERMINALS_UNAVAILABLE,
  type TerminalSink,
} from "@otk/client";
import type {
  ContainerTerminalStatus,
  FailureTarget,
  TerminalInfo,
  TerminalTarget,
} from "@otk/protocol";
import type { ThemeEngine } from "../../theme/engine.ts";
import {
  bindTerminalLinkTarget,
  createTerminalRenderer,
  type TerminalRenderer,
} from "../../terminal/adapter.ts";
import { terminalSocketFor } from "../../terminal/connections.ts";

interface Pane {
  alive: boolean;
  hasTerminalState: boolean;
  failure?: FeedbackFailure;
  sink?: TerminalSink;
  renderer?: TerminalRenderer;
  attachment?: TerminalAttachment;
  detachRun?: () => void;
}

function runTarget(id: string, pane: Pane): TerminalRunTarget {
  return {
    terminalID: id,
    bracketedPaste: () => pane.renderer!.bracketedPaste(),
    paste: (text) => pane.renderer!.paste(text),
    submit: () => pane.renderer!.submit(),
    erase: (count) => pane.renderer!.erase(count),
  };
}
export function terminalPrompt(text: string, title: string) {
  let length = 3;
  for (const match of text.matchAll(/`+/g)) {
    length = Math.max(length, match[0].length + 1);
  }
  const fence = "`".repeat(length);
  return {
    text: fence + "text\n" + text + "\n" + fence,
    label: ("Terminal: " + title).slice(0, 40),
  };
}

/** Session/lifecycle intents; the component only renders this state and slots. */
export function createTerminalPanel(
  connection: SidecarConnection,
  sessionID: string,
  theme: ThemeEngine,
  add: (text: string, label: string) => void,
  factory: StateFactory = createState,
  box?: TerminalBox,
  rendererFactory = createTerminalRenderer,
  operations?: { target: FailureTarget; report: OperationReportPort },
  containerStatus?: () =>
    | (ContainerTerminalStatus & { instanceLabel?: string })
    | undefined,
  sharedTerminals?: SessionTerminals,
) {
  const terminals = sharedTerminals ?? new SessionTerminals(
    terminalSocketFor(connection),
    connection,
    sessionID,
    factory,
    operations,
  );
  const store = factory({
    preparing: "",
    selection: "",
    containerTerminal: undefined as ContainerTerminalStatus | undefined,
    error: "" as FailureValue,
  });
  const panes = new Map<string, Pane>();
  const stopContainerStatus = !containerStatus &&
    connection.onContainerTerminal?.((status) =>
      store.update((state) => {
        state.containerTerminal = status;
      })
    );
  let alive = true,
    started = false,
    wasLoading = false,
    wasCreating = false,
    intent: { id: string; focus: boolean } | undefined,
    observed: string | undefined;
  const fail = (
    cause: unknown,
    actionLabel: string,
    pane?: Pane,
    report = true,
  ) => {
    if (!alive) return;
    const facts = { actionLabel, target: operations?.target ?? { sessionID } };
    const failure = failureValue(cause, facts);
    if (!failure) return;
    const error = new FeedbackFailure(failure);
    if (pane) {
      pane.failure = error;
      const requested = intent?.id ?? terminals.state.selected;
      if (!requested || panes.get(requested) !== pane) return;
    }
    if (report) operations?.report(operationFailure(cause, { facts }));
    const code = failure.failure?.value.code;
    if (code === "terminal-unavailable" || code === "method") {
      box?.markUnavailable(TERMINALS_UNAVAILABLE);
    }
    store.update((state) => {
      state.error = failure;
    });
    box?.runs.fail(error);
    return error;
  };
  // Input is admitted only after the mux restores the shell's active modes.
  const drain = () => {
    if (
      !alive || !started || !box?.runs.waiting || box.mode === "closed" ||
      box.unavailable || terminals.state.creating ||
      terminals.state.read.tag === "loading" ||
      terminals.state.read.tag === "failed"
    ) return;
    const requested = intent?.id ?? terminals.state.selected;
    const selected = terminals.state.list.find((item) => item.id === requested);
    if (!selected || selected.status !== "running") {
      void create(false);
      return;
    }
    const pane = panes.get(selected.id);
    if (pane?.failure) {
      box.runs.fail(pane.failure);
      return;
    }
    if (
      selected.id !== terminals.state.selected || !pane?.alive ||
      !pane.attachment || !pane.renderer ||
      !box.runs.ready(selected.id) ||
      terminals.state.disconnected.includes(selected.id)
    ) return;
    try {
      box.runs.deliver(selected.id);
      if (!box.runs.pending) pane.renderer.focus();
    } catch (cause) {
      fail(cause, TERMINAL_RUN_LABEL);
    }
  };
  const title = (id: string) =>
    terminals.state.list.find((item) => item.id === id)?.title ||
    `Terminal ${id}`;
  const display = () => {
    for (const [id, pane] of panes) {
      pane.renderer?.visible(id === terminals.state.selected);
    }
    store.update((state) => {
      state.selection =
        panes.get(terminals.state.selected ?? "")?.renderer?.selection() ?? "";
    });
  };
  // A retained renderer can remain attached while offscreen. The write port
  // exists only while its live channel can actually accept bytes.
  const bindRunTarget = (id: string, pane: Pane) => {
    if (!box) return;
    const { list, disconnected } = terminals.state;
    if (
      pane.alive && pane.renderer && pane.hasTerminalState &&
      pane.attachment?.retained &&
      !disconnected.includes(id) &&
      list.some((item) => item.id === id && item.status === "running")
    ) {
      pane.detachRun ??= box.runs.attach(runTarget(id, pane));
    } else {
      pane.detachRun?.();
      pane.detachRun = undefined;
    }
  };
  const activate = (id: string, pane: Pane) => {
    const selection = intent;
    if (!alive || !pane.alive || !pane.renderer || selection?.id !== id) return;
    const sink = pane.renderer.sink;
    const adoptTerminalState = () => {
      if (!alive || !pane.alive || pane.hasTerminalState) return;
      pane.hasTerminalState = true;
      bindRunTarget(id, pane);
      drain();
    };
    pane.sink ??= {
      ...sink,
      reset(cols, rows, checkpoint) {
        pane.hasTerminalState = false;
        bindRunTarget(id, pane);
        sink.reset(cols, rows, checkpoint);
        if (checkpoint.length) adoptTerminalState();
      },
      write(bytes) {
        sink.write(bytes);
        // A replay attach's empty snapshot only opens the transport. In
        // particular, encoding before the initial prompt bytes arrive uses
        // Ghostty's reset modes, not those of the attached shell.
        if (bytes.length) adoptTerminalState();
      },
    };
    pane.attachment = terminals.show(id, pane.sink);
    bindRunTarget(id, pane);
    intent = undefined;
    store.update((state) => {
      state.preparing = "";
    });
    display();
    if (selection.focus && box?.runs.pending?.terminalID !== id) {
      pane.renderer.focus();
    }
    drain();
  };
  // An authoritative list or late renderer can select without moving focus.
  const prepare = (id: string, focus = false) => {
    if (!alive || !terminals.state.list.some((item) => item.id === id)) return;
    intent = { id, focus: focus || (intent?.id === id && intent.focus) };
    store.update((state) => {
      state.preparing = id;
      state.selection = "";
    });
    const pane = panes.get(id);
    if (pane?.failure) drain();
    else if (pane) activate(id, pane);
  };
  const select = (id: string) => prepare(id, true);
  const unlisten = terminals.subscribe(() => {
    const { read, creating } = terminals.state;
    const loading = read.tag === "loading";
    const createEnded = wasCreating && !creating;
    wasCreating = !!creating;
    if (read.tag === "ready" || read.tag === "empty") {
      box?.runs.present(
        terminals.state.list.filter((item) => item.status === "running").map((
          item,
        ) => item.id),
      );
    }
    for (const [id, pane] of panes) bindRunTarget(id, pane);
    const refreshed = wasLoading && !loading;
    wasLoading = loading;
    const selected = terminals.state.selected;
    const requested = intent?.id;
    if (
      requested && !terminals.state.list.some((item) => item.id === requested)
    ) {
      intent = undefined;
      store.update((state) => {
        state.preparing = "";
      });
    }
    if (!intent && selected && selected !== observed) prepare(selected);
    observed = selected;
    display();
    if (refreshed && box) {
      if (read.tag === "failed") {
        // SessionTerminals already reports the read; inform local Run only.
        fail(
          new FeedbackFailure(read.error || read.cause),
          "Opening terminal",
          undefined,
          false,
        );
      } else if (box.unavailable) {
        store.update((state) => {
          state.error = "";
        });
        box.markUnavailable(undefined);
      }
    }
    // A rejected create leaves the same list. Its result publishes refusal
    // before another queued Run can request a fresh shell.
    if (
      !createEnded ||
      terminals.state.list.some((row) => row.status === "running")
    ) drain();
  });
  const stopRuns = box?.subscribe(drain);
  const stopTheme = theme.subscribe(() => {
    for (const pane of panes.values()) {
      pane.renderer?.theme(theme.snapshot().colors);
    }
  });
  const create = (
    focus: boolean,
    target: TerminalTarget = "host",
  ): Promise<void> => {
    store.update((state) => {
      state.error = "";
    });
    return terminals.create(80, 24, target)
      .then(
        (info) => {
          if (alive && info && terminals.state.selected === info.id) {
            prepare(info.id, focus);
          }
        },
      ).catch((cause) => {
        fail(cause, "Creating terminal");
      }).finally(() => {
        if (alive) drain();
      });
  };
  const pendingRun = () => box?.runs.pending;
  const readyForRun = (id?: string) =>
    !!id && !!box?.runs.ready(id) &&
    !terminals.state.disconnected.includes(id);
  const runReady = () => readyForRun(pendingRun()?.terminalID);
  const focus = () => {
    if (alive) panes.get(terminals.state.selected ?? "")?.renderer?.focus();
  };
  const actOnPending = (act: "confirm" | "cancel") => {
    const expected = pendingRun();
    const id = expected?.terminalID;
    if (!alive || !box || !id || !readyForRun(id)) return;
    if (terminals.state.selected !== id) select(id);
    if (!alive || terminals.state.selected !== id || !readyForRun(id)) return;
    try {
      if (box.runs[act](expected)) focus();
    } catch (cause) {
      fail(
        cause,
        act === "confirm" ? TERMINAL_RUN_LABEL : "Cancel pasted command",
      );
    }
  };
  return {
    terminals,
    get state() {
      return {
        ...store.state,
        creating: !!terminals.state.creating,
        closing: terminals.state.closing,
      };
    },
    title,
    select,
    create: (focus = true) => create(focus),
    containerTerminal: ():
      | (ContainerTerminalStatus & { instanceLabel?: string })
      | undefined =>
      containerStatus ? containerStatus() : store.state.containerTerminal,
    createContainer: () =>
      (containerStatus ? containerStatus() : store.state.containerTerminal)
          ?.available
        ? create(true, "container")
        : Promise.resolve(),
    target: (id?: string) =>
      terminals.state.list.find((item) => item.id === id)?.target,
    focus,
    pendingRun,
    runReady,
    confirmRun: () => actOnPending("confirm"),
    cancelRun: () => actOnPending("cancel"),
    failure: (cause: unknown) => fail(cause, "Opening terminal"),
    selectedIndex: () =>
      terminals.state.list.findIndex((item) =>
        item.id === terminals.state.selected
      ),
    selectIndex(index: number) {
      const info = terminals.state.list[index];
      if (info) select(info.id);
    },
    closeIndex(index: number, published?: () => void) {
      const info = terminals.state.list[index];
      if (info) return this.close(info.id, published);
    },
    async start() {
      const recovering = terminals.recover();
      await terminals.refresh();
      if (!alive) return;
      started = true;
      if (terminals.state.read.tag === "failed") return;
      if (
        terminals.state.read.tag === "empty" && !recovering &&
        !terminals.state.creating
      ) {
        await create(false);
      }
      drain();
    },
    wants(id: string) {
      return terminals.state.selected === id || store.state.preparing === id ||
        terminals.state.retained.includes(id);
    },
    mount(id: string, element: HTMLElement): () => void {
      const pane: Pane = { alive: true, hasTerminalState: false };
      panes.set(id, pane);
      const links = bindTerminalLinkTarget(
        element,
        (x, y) => pane.renderer?.linkAt(x, y),
      );
      void rendererFactory(element, {
        colors: theme.snapshot().colors,
        input: (bytes, origin) => {
          pane.attachment?.input(bytes);
          if (origin === "user" && pane.detachRun) box?.runs.input(id);
        },
        resize: (cols, rows) => pane.attachment?.resize(cols, rows),
        selection: (text) => {
          if (
            alive && terminals.state.selected === id &&
            store.state.selection !== text
          ) {
            store.update((state) => {
              state.selection = text;
            });
          }
        },
        meta: () => {},
        activateLink: links.activate,
      }).then((renderer) => {
        if (!alive || !pane.alive) {
          renderer.dispose();
          return;
        }
        pane.renderer = renderer;
        renderer.theme(theme.snapshot().colors);
        if (terminals.state.selected === id && !intent) prepare(id);
        else activate(id, pane);
      }).catch((cause) => {
        if (pane.alive && panes.get(id) === pane) {
          fail(cause, "Opening terminal", pane);
        }
      });
      return () => {
        pane.alive = false;
        links.release();
        pane.detachRun?.();
        pane.attachment?.close();
        pane.renderer?.dispose();
        if (panes.get(id) === pane) panes.delete(id);
      };
    },
    async close(id: string, published?: () => void) {
      if (terminals.state.closing.includes(id)) return;
      store.update((state) => {
        state.error = "";
      });
      try {
        await terminals.close(id, published);
      } catch (cause) {
        const error = fail(cause, "Closing terminal", undefined, !published);
        // Controls get the same failure, but only their consumer reports it.
        if (published) throw error ?? cause;
      }
    },
    addSelection() {
      const id = terminals.state.selected;
      const text = panes.get(id ?? "")?.renderer?.selection() ?? "";
      if (!id || !text) return;
      const chip = terminalPrompt(text, title(id));
      add(chip.text, chip.label);
    },
    dispose() {
      alive = false;
      intent = undefined;
      unlisten();
      if (stopContainerStatus) stopContainerStatus();
      stopRuns?.();
      stopTheme();
      if (!sharedTerminals) terminals.dispose();
      for (const pane of panes.values()) {
        pane.alive = false;
        pane.detachRun?.();
        pane.renderer?.dispose();
      }
      panes.clear();
    },
  };
}
export type TerminalPanelModel = ReturnType<typeof createTerminalPanel>;

/** Stable render factories follow terminal identity, never its changing ordinal. */
export function terminalTabs<T>(
  list: () => readonly TerminalInfo[],
  title: (id: string) => string,
  panel: (id: string) => T,
  closeable: (id: string) => boolean = () => true,
) {
  const tabs = new Map<
    string,
    {
      id: string;
      readonly label: string;
      readonly closeable: boolean;
      panel(): T;
    }
  >();
  return () => {
    const ids = new Set(list().map((info) => info.id));
    for (const id of tabs.keys()) if (!ids.has(id)) tabs.delete(id);
    return list().map(({ id }) => {
      let tab = tabs.get(id);
      if (!tab) {
        tabs.set(
          id,
          tab = {
            id,
            get label() {
              return title(id);
            },
            get closeable() {
              return closeable(id);
            },
            panel: () => panel(id),
          },
        );
      }
      return tab;
    });
  };
}
