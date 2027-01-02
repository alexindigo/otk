// SPDX-License-Identifier: LGPL-3.0-only
import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { Portal } from "@solidjs/web";
import {
  type ActionControl,
  countLabel,
  FeedbackFailure,
  type TerminalBox,
  type TerminalRun,
} from "@otk/client";
import { useShellPorts } from "../../shell/context.tsx";
import { useSessionPorts } from "../../registries/session.tsx";
import type {
  ComposerDockDefinition,
  DialogRegistry,
  SurfaceRegistry,
} from "../../registries/shell.ts";
import {
  CubePlusIcon,
  PlusIcon,
  ReconnectIcon,
  TerminalIcon,
} from "../../components/ChromeIcons.tsx";
import { TabPanels, TabStrip } from "../../components/Tabs.tsx";
import type { UnsettledPaint } from "../../components/Unsettled.tsx";
import { SurfaceDisclosure } from "../../components/Disclosure.tsx";
import ActionButton from "../../components/ActionButton.tsx";
import { RunIcon } from "../../components/tools/ToolIcons.tsx";
import PaneState from "../../components/PaneState.tsx";
import TerminalMount from "../../components/TerminalMount.tsx";
import ProgressStatus from "../../components/ProgressStatus.tsx";
import Surface from "../../components/surface/Surface.tsx";
import { contextTarget } from "../../components/context-target.ts";
import { ownedCommand, useCommandPorts } from "../../keyboard/context.tsx";
import { focusControl } from "../../keyboard/focus.ts";
import { solidState } from "../../state/binding.ts";
import {
  sessionTerminalTarget,
  terminalSessionFor,
} from "../../terminal/connections.ts";
import { terminalFrame } from "../../terminal/effects.ts";
import {
  createTerminalPanel,
  type TerminalPanelModel,
  terminalTabs,
} from "./model.ts";
import "./terminal.css" with { type: "text" };

export const terminalDockID = (session: string) =>
  `otk-terminal-dock-${encodeURIComponent(session)}`;

interface ExpandedTerminal {
  mount(element: HTMLElement): void;
  release(): void;
  collapse(): void;
}
export function registerTerminalDialog(dialogs: DialogRegistry): void {
  dialogs.register<ExpandedTerminal>({
    id: "terminal",
    title: "Terminal",
    size: "editor",
    ended: (input) => input.collapse(),
    component: (props) => {
      let host!: HTMLDivElement;
      onSettled(() => {
        props.input.mount(host);
        return props.input.release;
      });
      return (
        <div
          class="otk-terminal-dialog-host"
          ref={(element) => {
            host = element;
          }}
        />
      );
    },
  });
}
function Pane(props: { model: TerminalPanelModel; id: string }) {
  return (
    <div class="otk-terminal-pane">
      <TerminalMount
        id={props.id}
        inert={props.model.terminals.state.disconnected.includes(props.id)}
        mount={(element) => props.model.mount(props.id, element)}
      />
    </div>
  );
}
function PendingRow(props: {
  run: TerminalRun;
  ready(): boolean;
  confirm: ActionControl;
  cancel: ActionControl;
}) {
  let runButton: HTMLElement | undefined;
  const frame = terminalFrame();
  createEffect(() => props.ready() && props.run.id, (id) => {
    if (!id) return;
    frame.schedule(() => {
      runButton?.focus({ preventScroll: true });
    });
    return frame.cancel;
  });
  const lines = () => props.run.text.split("\n");
  return (
    <div
      class="otk-terminal-pending"
      role="group"
      aria-label="Pasted command"
      data-otk-keyboard="local"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        void props.cancel.run();
      }}
    >
      <span class="otk-terminal-pending-label otk-control-label">Pasted</span>
      <code class="otk-terminal-pending-text" title={props.run.text}>
        {lines()[0]}
      </code>
      <Show when={lines().length > 1}>
        <span class="otk-terminal-pending-label otk-control-label">
          {`+${countLabel(lines().length - 1, "line")}`}
        </span>
      </Show>
      <span class="otk-terminal-pending-space" />
      <ActionButton
        action={props.confirm}
        class="otk-terminal-run"
        appearance="cta-label"
        ref={(element) => {
          runButton = element;
        }}
      >
        <RunIcon size="compact" />
        <span class="otk-control-label">Run</span>
      </ActionButton>
      <ActionButton action={props.cancel} class="otk-terminal-cancel">
        <span class="otk-control-label">Cancel</span>
      </ActionButton>
    </div>
  );
}

const terminalIntentPaint: UnsettledPaint = {
  settled: "var(--otk-fg-2)",
  requested: "var(--otk-fg)",
};

function TerminalContent(
  props: { model: TerminalPanelModel; box: TerminalBox; dockID: string },
) {
  const model = props.model, commands = useCommandPorts();
  ownedCommand(commands, {
    id: "terminal.add-to-prompt",
    title: "Add to prompt",
    description:
      "Terminal selection - insert the selected text into the draft.",
    category: "Terminal",
    context: { kind: "terminal", order: 10 },
    enabled: () => !!model.state.selection,
    run: () => model.addSelection(),
  });
  const owner = createUniqueId();
  const control = (
    id: string,
    title: string,
    description: string,
    run: () => unknown | Promise<unknown>,
    enabled?: () => boolean,
    availability?: ActionControl["availability"],
  ) => {
    const command = `${id}@${owner}`;
    ownedCommand(commands, {
      id: command,
      title,
      description,
      category: "Terminal",
      scope: "control",
      enabled,
      availability,
      run,
    });
    return commands.commands.control(command, undefined, {
      target: { label: title },
      shown: () => true,
      unshown: `${title} did not complete.`,
      recovery: "Check the terminal and try again",
    });
  };
  const add = commands.commands.control("terminal.add-to-prompt", undefined, {
    target: { label: "Add to prompt" },
    shown: () => true,
    unshown: "The terminal selection was not added to the prompt.",
    recovery: "Select the text and try again",
  });
  let emptyCreate: HTMLElement | undefined;
  let headerCreate: HTMLElement | undefined;
  const listRead = () => model.terminals.state.read;
  const hasTerminals = () => model.terminals.state.list.length > 0;
  const listFailure = () => {
    const read = listRead();
    return read.tag === "failed" ? read.cause : undefined;
  };
  const create = control(
    "terminal.create",
    "New terminal",
    "New terminal - open another shell in the current session directory.",
    async () => {
      const origin = emptyCreate;
      const doc = origin?.ownerDocument;
      const transfer = !!origin && doc?.activeElement === origin;
      await model.create(!transfer);
      if (!transfer || !doc) return;
      onSettled(() => {
        // Only recover the invoking control's focus, not newer user focus.
        const active = doc.activeElement;
        if (active !== origin && active !== doc.body) return;
        focusControl(hasTerminals() ? headerCreate : emptyCreate, {
          preventScroll: true,
        });
      });
    },
  );
  const containerLabel = "New terminal in container";
  const containerTitle = () => {
    const name = model.containerTerminal()?.instanceLabel;
    return name ? `${containerLabel}: ${name}` : containerLabel;
  };
  const createContainer = control(
    "terminal.create-container",
    containerLabel,
    `${containerLabel} - open a shell inside this session's container, in the session directory.`,
    model.createContainer,
    undefined,
    () =>
      model.containerTerminal() ?? {
        available: false,
        reason: "This session does not support container terminals.",
        hidden: true,
      },
  );
  const runPending = control(
    "terminal.run-pending",
    "Run",
    "Staged command - submit the pasted command in this terminal.",
    model.confirmRun,
    model.runReady,
  );
  const cancelPending = control(
    "terminal.cancel-pending",
    "Cancel",
    "Staged command - remove the pasted text without running it.",
    model.cancelRun,
    model.runReady,
  );
  const sizePort = {
    get expanded() {
      return props.box.mode === "expanded";
    },
    target: `${props.dockID}-content`,
    setExpanded: (expanded: boolean) =>
      expanded ? props.box.expand() : props.box.collapse(),
  };
  const visibilityPort = {
    get expanded() {
      return props.box.mode !== "closed";
    },
    target: props.dockID,
    setExpanded: (expanded: boolean) => props.box.setVisible(expanded),
  };
  let resizeButton: HTMLElement | undefined;
  const closeID = `terminal.close@${owner}`;
  ownedCommand(commands, {
    id: closeID,
    title: "Close terminal",
    description: "Terminal - close this shell.",
    category: "Terminal",
    scope: "control",
    arguments: { type: "string" },
    run: (context, id: string) => {
      // Move focus off the disappearing X onto a persistent frame control.
      resizeButton?.focus();
      return model.closeIndex(
        model.terminals.state.list.findIndex((item) => item.id === id),
        context.published,
      );
    },
  });
  /** Closes one shell. The box mode is the TerminalBox's alone. */
  const close = (id: string) =>
    commands.commands.control(closeID, id, {
      target: { label: model.title(id) },
      unshown: "The terminal did not close.",
      recovery: "Check the terminal and try closing it again",
    });
  const sizeLabel = () =>
    props.box.mode === "expanded" ? "Collapse terminal" : "Expand terminal";
  const disconnected = (id?: string) =>
    !!id && model.terminals.state.disconnected.includes(id);
  const tabs = terminalTabs(
    () => model.terminals.state.list,
    model.title,
    (id) => (
      <Show when={model.wants(id)}>
        <Pane model={model} id={id} />
      </Show>
    ),
    (id) => !model.state.closing.includes(id),
  );
  const pendingTab = () => {
    const target = model.terminals.state.creating;
    if (!target) return;
    return {
      label: target === "container"
        ? "Opening container terminal"
        : "Opening terminal",
      paint: terminalIntentPaint,
    };
  };
  return (
    <section
      class="otk-terminal"
      id={sizePort.target}
      aria-label="Terminal"
      ref={contextTarget(() => ({ kind: "terminal", data: undefined }))}
    >
      <Surface
        density="panel"
        layout="fill"
        scrollable={false}
        title={
          <>
            <Show when={props.box.mode !== "expanded"}>
              <h2 class="otk-control-label">Terminal</h2>
            </Show>
            <TabStrip
              label="Terminals"
              tooltip={(tab) =>
                disconnected(tab.id)
                  ? "Terminal disconnected - reconnect to this shell."
                  : `Terminal ${tab.label} - switch to this shell.`}
              marker={(tab) => (
                <span class="otk-terminal-tab-indicator" aria-hidden="true">
                  <Show
                    when={disconnected(tab.id)}
                    fallback={model.target(tab.id) === "container"
                      ? <CubePlusIcon marker />
                      : <TerminalIcon />}
                  >
                    <ReconnectIcon />
                  </Show>
                </span>
              )}
              compact
              tabs={tabs()}
              selected={model.selectedIndex()}
              onSelect={model.selectIndex}
              closeAction={close}
              pendingTab={pendingTab()}
              unsettled={(tab) =>
                tab.id && model.state.closing.includes(tab.id)
                  ? terminalIntentPaint
                  : undefined}
            />
          </>
        }
        titleAction={
          <div class="otk-terminal-actions">
            <div class="otk-terminal-list-readout">
              <Show
                when={hasTerminals() && listFailure()}
                fallback={<ProgressStatus text="" />}
              >
                {(feedback) => (
                  <PaneState feedback={feedback()} placement="flow" />
                )}
              </Show>
            </div>
            <Show when={model.state.selection}>
              <ActionButton
                action={add}
                status="owner-tooltip"
                onFeedback={(outcome) =>
                  model.failure(new FeedbackFailure(outcome.feedback))}
              >
                Add to prompt
              </ActionButton>
            </Show>
            <Show when={hasTerminals()}>
              <ActionButton
                action={create}
                class="otk-icon-button"
                label="New terminal"
                title="New terminal"
                ref={(element) => headerCreate = element}
                busy={model.state.creating}
                onFeedback={(outcome) =>
                  model.failure(new FeedbackFailure(outcome.feedback))}
              >
                <PlusIcon />
              </ActionButton>
            </Show>
            <Show when={model.containerTerminal()}>
              <ActionButton
                action={createContainer}
                status="owner-tooltip"
                class="otk-icon-button"
                label={containerTitle()}
                title={containerTitle()}
                busy={model.state.creating}
                onFeedback={(outcome) =>
                  model.failure(new FeedbackFailure(outcome.feedback))}
              >
                <CubePlusIcon />
              </ActionButton>
            </Show>
            <SurfaceDisclosure
              mode="terminal"
              face="size"
              port={sizePort}
              class="otk-icon-button"
              label={sizeLabel()}
              hint="Terminal size - expand the dock or restore its previous height."
              ref={(element) => resizeButton = element}
            />
            <SurfaceDisclosure
              mode="terminal"
              face="hide"
              port={visibilityPort}
              class="otk-icon-button"
              label="Hide terminal"
              hint="Terminal dock - hide the panel without closing the shell."
            />
          </div>
        }
      >
        <div class="otk-terminal-screen">
          <Show
            when={hasTerminals()}
            fallback={
              <div class="otk-terminal-empty-body">
                <PaneState>
                  <div class="otk-terminal-empty">
                    <Show
                      when={!listFailure()}
                      fallback={
                        <PaneState feedback={listFailure()} placement="flow" />
                      }
                    >
                      <Show
                        when={listRead().tag === "empty"}
                        fallback={
                          <ProgressStatus
                            text={model.state.creating
                              ? "Opening terminal..."
                              : "Loading terminals..."}
                          />
                        }
                      >
                        <p class="otk-terminal-empty-note">
                          No terminals in this session
                        </p>
                        <ActionButton
                          action={create}
                          class="otk-terminal-empty-action"
                          ref={(element) => emptyCreate = element}
                          pendingLabel="Opening terminal..."
                        >
                          <PlusIcon />
                          <span class="otk-control-label">New terminal</span>
                        </ActionButton>
                      </Show>
                    </Show>
                  </div>
                </PaneState>
              </div>
            }
          >
            <TabPanels tabs={tabs()} selected={model.selectedIndex()} />
          </Show>
          <Show when={model.pendingRun()}>
            {(run) => (
              <div class="otk-terminal-preview-slot">
                <PendingRow
                  run={run()}
                  ready={model.runReady}
                  confirm={runPending}
                  cancel={cancelPending}
                />
              </div>
            )}
          </Show>
        </div>
      </Surface>
    </section>
  );
}
/** One Portal content lifetime; changing its mount moves DOM, not attachments. */
function OpenTerminal(
  props: NonNullable<ReturnType<typeof sessionTerminalTarget>> & {
    dock: HTMLDivElement;
  },
) {
  const shell = useShellPorts(),
    { commands, reportOperation } = useCommandPorts();
  const target = {
    sidecarId: props.sidecarId,
    sessionID: props.sessionID,
  };
  const dock = props.dock;
  const [destination, setDestination] = createSignal<HTMLElement>(dock);
  let alive = true,
    dialog: { close(): void } | undefined;
  const focusFrame = terminalFrame();
  let pendingPrompt: (() => void) | undefined;
  const focus = () => {
    focusFrame.schedule(() => {
      if (!alive) return;
      // Deliver the selection even if a replacement modal now owns focus.
      if (pendingPrompt) {
        const add = pendingPrompt;
        pendingPrompt = undefined;
        add();
        return;
      }
      const modal = document.querySelector("dialog:modal");
      if (modal && !modal.contains(destination() ?? null)) return;
      model.focus();
    });
  };
  const model = createTerminalPanel(
    props.connection,
    props.sessionID,
    shell.theme,
    (text) => {
      if (props.box.mode !== "expanded") {
        return shell.addToPrompt(text);
      }
      pendingPrompt = () => {
        void shell.addToPrompt(text);
      };
      props.box.collapse();
      focus();
    },
    solidState,
    props.box,
    undefined,
    reportOperation && { target, report: reportOperation },
    shell.containerTerminal &&
      (() => shell.containerTerminal?.(props.sidecarId, props.sessionID)),
    terminalSessionFor(
      props.connection,
      props.sessionID,
      reportOperation && {
        target,
        report: reportOperation,
      },
    ),
  );
  onSettled(() => {
    void model.start();
    createEffect(() => props.box.mode, (mode, previous) => {
      if (mode === "expanded") {
        void commands.run<{ close(): void }>("dialog.open", {
          id: "terminal",
          input: {
            mount: (element: HTMLElement) => {
              if (alive) {
                setDestination(element);
                focus();
              }
            },
            release: () => {
              if (alive) {
                setDestination(dock);
                focus();
              }
            },
            collapse: () => props.box.collapse(),
          } satisfies ExpandedTerminal,
        }).then((handle) => {
          if (alive && props.box.mode === "expanded") dialog = handle;
          else handle.close();
        }).catch(model.failure);
      } else if (mode === "docked" && previous === "expanded") {
        dialog?.close();
        dialog = undefined;
        setDestination(dock);
        focus();
      }
    });
    return () => {
      alive = false;
      focusFrame.cancel();
      dialog?.close();
      model.dispose();
    };
  });
  return (
    <Portal mount={destination()}>
      <TerminalContent
        model={model}
        box={props.box}
        dockID={terminalDockID(props.sessionID)}
      />
    </Portal>
  );
}
function SessionBox(
  target: NonNullable<ReturnType<typeof sessionTerminalTarget>>,
) {
  let dock!: HTMLDivElement;
  // Keep the ARIA target mounted even while there is no active terminal panel.
  return (
    <>
      <div
        id={terminalDockID(target.sessionID)}
        class="otk-terminal-dock-host"
        hidden={target.box.mode !== "docked"}
        ref={(element) => {
          dock = element;
        }}
      />
      <Show when={target.box.mode !== "closed"}>
        <OpenTerminal {...target} dock={dock} />
      </Show>
    </>
  );
}
export function registerTerminalDock(
  registry: SurfaceRegistry<ComposerDockDefinition>,
): void {
  registry.register({
    id: "terminal",
    visible: (session, shell) =>
      sessionTerminalTarget(session, shell)?.box.mode === "docked",
    component: () => {
      const shell = useShellPorts(), session = useSessionPorts();
      const targets = () => {
        const target = sessionTerminalTarget(session, shell);
        return target ? [target] : [];
      };
      return (
        <For each={targets()} keyed={(target) => target.box}>
          {(selected) => <SessionBox {...untrack(selected)} />}
        </For>
      );
    },
  });
}
