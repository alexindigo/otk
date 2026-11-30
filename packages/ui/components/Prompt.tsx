// SPDX-License-Identifier: LGPL-3.0-only
import { focusControl } from "../keyboard/focus.ts";
import "./Prompt.css" with { type: "text" };
import PromptText, { type PromptTextControl } from "./prompt/PromptText.tsx";
import PromptPill from "./prompt/PromptPill.tsx";
import Chips from "./prompt/Chips.tsx";
import { createEffect, createSignal, For, onSettled, Show } from "solid-js";
import {
  type Chip,
  type Draft,
  type DraftChange,
  hasDraftContent,
  serialize,
} from "./prompt/model.ts";
import { createCompletion } from "./prompt/Completion.tsx";
import { useUiRegistries } from "../registries/context.tsx";
import type {
  PromptAction,
  PromptContext,
  PromptProps,
} from "../registries/prompt.ts";
import {
  commandHints,
  ownedCommand,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";
import { createKeyboard } from "../keyboard/dispatcher.ts";
import { useSessionPorts } from "../registries/session.tsx";
import { MoreIcon, SendIcon, SettingsIcon, StopIcon } from "./ChromeIcons.tsx";
import {
  composerLabel,
  type ComposerSource,
  createComposerAction,
  createDraftEdits,
  draftCaret,
  type DraftEdit,
  type DraftSelection,
  effectiveSelection,
  operationNotice,
} from "@otk/client";
import { ModelLabel, PromptSetting, selectionLabel } from "./prompt/labels.tsx";
import { contextTarget } from "./context-target.ts";
import PrimaryAction from "./PrimaryAction.tsx";
import ActionButton from "./ActionButton.tsx";
import { bindPrimaryAction } from "../state/primary-action.ts";
import OverflowRow from "./OverflowRow.tsx";
import Popover, { type PopoverControl } from "./surface/Popover.tsx";
import Menu from "./surface/Menu.tsx";
import PromptActionButton from "./PromptActionButton.tsx";

const INTERRUPT_WINDOW_MS = 5000;
const SETTINGS_KEY = "settings";
const SETTINGS_LABEL = "Next message settings";
const JOIN_LABEL = "Join the conversation";
const joinAction = {
  label: JOIN_LABEL,
  visible: true,
  available: true,
  pending: false,
} as const;

/** Input and submission lifetime; concrete prompt concepts are injected features. */
export default function Prompt(props: PromptProps): import("solid-js").Element {
  const session = useSessionPorts();
  const [joined, setJoined] = createSignal(false);
  const collapsed = () => !!props.joinRequired && !joined();
  const editable = () => !collapsed() && !props.suspended;
  const pending = () => primaryState().sending;
  const report = useOperationReporter();
  const [lastRefusal, setRefusal] = createSignal<
      {
        reason: string;
        source: ComposerSource;
      } | undefined
    >(undefined, {
      equals: (a, b) => a?.reason === b?.reason && a?.source === b?.source,
    }),
    [armed, setArmed] = createSignal(false),
    [caret, setCaret] = createSignal(0);
  let active = true, text: PromptTextControl | undefined;
  // Capture the session-bound writer: a late send/upload must never edit a
  // replacement session, and must still finish updating its retained draft.
  const write = props.onChange;
  const edits = createDraftEdits(write);
  let deadline = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const ports = useCommandPorts();
  const keyboard = ports.keyboard ??
    createKeyboard(ports.commands, (error) => ctx.fail(error));
  onSettled(() =>
    ports.keyboard?.focusHome(() =>
      !editable() || props.value.editor || !text?.root() ? undefined : {
        element: text.root()!,
        toEnd: () => text?.select(draftCaret(props.value.input.length)),
      }
    )
  );
  const hints = commandHints({ commands: ports.commands, keyboard });
  const submitTitle = () => {
    const newline = hints.keys("prompt.newline");
    const interrupt = hints.keys("session.interrupt");
    if (armed() && interrupt) return `${interrupt} again to interrupt`;
    return [
      hints.title("prompt.submit", composerLabel("send")),
      newline && `${newline} for newline`,
      interrupt && `${interrupt} twice to interrupt`,
    ].filter(Boolean).join("; ");
  };
  const releases: (() => void)[] = [];
  const selection = () =>
    text?.selection() ?? draftCaret(props.value.input.length);
  const settleDraft = (
    update: DraftChange,
    caret?: number | ((draft: Draft) => number | undefined),
  ) => {
    const before = selection();
    let at: number | undefined;
    const draft = write((current) => {
      const next = typeof update === "function" ? update(current) : update;
      at = typeof caret === "function" ? caret(next) : caret;
      if (at !== undefined && active) edits.record(current, next, before);
      return next;
    });
    if (at !== undefined && active && !props.suspended) {
      text?.select(draftCaret(at));
    }
    return draft;
  };
  const change: PromptContext["change"] = (update, caret) =>
    props.suspended ? write((draft) => draft) : settleDraft(update, caret);
  const apply = (edit: DraftEdit, before: DraftSelection) => {
    if (!editable()) return before;
    primary.input(edit.kind === "replace" ? edit.text : null);
    setRefusal(undefined);
    return edits.apply(edit, before);
  };
  const ctx: PromptContext = {
    ...session,
    commands: ports.commands,
    keyboard,
    own: (release) => releases.push(release),
    mount: (setup) => onSettled(setup),
    props,
    change,
    settleDraft,
    caret,
    active: () => active,
    collapsed,
    selection,
    focus: () => {
      if (!props.suspended) focusControl(text?.root());
    },
    focused: () =>
      editable() && !text?.composing() &&
      document.activeElement === text?.root() &&
      !props.value.editor,
    nextSelection: (draft = props.value) =>
      features.find((feature) => feature.selection)?.selection?.(draft) ??
        effectiveSelection(draft, { context: props.context, agents: [] }),
    ready: async () => {
      await Promise.all(features.map((feature) => feature.ready?.()));
    },
    fail: (error) => {
      if (session?.feedback) session.feedback.fail(error);
      report(error, {
        actionLabel: "Using the composer",
        target: session?.failureTarget?.(),
      });
    },
    acceptFiles: async (files) => {
      for (const feature of features) {
        if (!editable()) return;
        await feature.drop?.(files);
      }
    },
  };
  const features = useUiRegistries().prompt.create(ctx);
  const openChip = (chip: Chip) =>
    features.find((feature) => feature.openChip)?.openChip?.(chip);
  const removeChip = (chip: Chip) =>
    text?.select(apply({ kind: "remove", id: chip.id }, selection()));
  const actions = features.flatMap((feature) =>
    feature.action ? [feature.action()] : []
  );
  const toolbarActions = () =>
    actions.filter((action) => !action.needsInput || !collapsed());
  const toolbarItems = (): { key: string; action?: PromptAction }[] => [
    { key: SETTINGS_KEY },
    ...toolbarActions().map((action) => ({ key: action.key, action })),
  ];
  // Invoke synchronously so feature-owned preventDefault still precedes native
  // paste, then contain either a synchronous throw or an asynchronous rejection.
  const interact = (action: () => void | Promise<void>) => {
    try {
      void Promise.resolve(action()).catch(ctx.fail);
    } catch (error) {
      ctx.fail(error);
    }
  };
  const completion = createCompletion(ctx, features);
  // The input owns its focus port. Resume only when the replacing surface has
  // released focus, preserving a reader's newer focus elsewhere in the shell.
  createEffect(editable, (ready, previous) => {
    if (
      previous === false && ready && document.activeElement === document.body
    ) {
      ctx.focus();
    }
  });
  createEffect(joined, (joined) => {
    if (joined && editable()) ctx.focus();
  });
  const facts = (draft: PromptProps["value"]) => ({
    active,
    suspended: !editable(),
    connected: props.connected,
    supported:
      features.map((feature) => feature.enabled?.()).find((value) =>
        value !== undefined
      ) ?? ctx.supports("prompt"),
    stopSupported: ctx.supports("prompt"),
    content: hasDraftContent(draft),
    chips: draft.chips,
    ...props.activity(),
  });
  const performSend = async (
    draft: PromptProps["value"],
    activation: string,
    source: ComposerSource,
  ) => {
    const capture = props.captureSend?.(draft);
    const draftSend = capture && { ...capture, activation };
    const parts = serialize(draft);
    const effective = ctx.nextSelection(draft);
    const selection = effective.input;
    let handled = false;
    for (const feature of features) {
      if (await feature.submit?.(draft, parts, selection, draftSend)) {
        handled = true;
        break;
      }
    }
    if (!handled) {
      await props.onSubmit(
        parts,
        draft.mode,
        selection,
        draftSend,
        source === "steer" ? "steer" : "queue",
      );
    }
    for (const feature of features) {
      try {
        await feature.submitted?.(draft, selection, handled);
      } catch (cause) {
        ctx.fail(cause);
      }
    }
  };
  const primary = createComposerAction({
    facts,
    draft: () => props.value,
    local: (draft) => {
      for (const feature of features) {
        const command = feature.localCommand?.(draft);
        if (command) return command;
      }
    },
    prepare: ctx.ready,
    send: performSend,
    stop: props.onStop,
    refuse: (reason, _source, recheckAs, admitted) => {
      if (admitted) {
        ports.reportOperation?.(operationNotice("warning", "Prompt not sent", {
          occurrence: admitted.activation,
          facts: { reason, target: session?.failureTarget?.() },
        }));
        return;
      }
      if (active) setRefusal({ reason, source: recheckAs });
    },
    begin: () => {
      setRefusal(undefined);
      session?.feedback?.clear();
    },
  });
  const activate = (source: ComposerSource) =>
    primary.activate(source).catch(ctx.fail);
  // Draft custody can publish without replacing the text. Only a replacement
  // invalidates Enter here; native edit intents already go through input().
  createEffect(() => props.value.input, (input, previous) => {
    if (previous !== undefined && input !== previous) primary.cancelEnter();
  });
  createEffect(() => !editable() || !!props.value.editor, (unavailable) => {
    if (unavailable) primary.cancelEnter();
  });
  const primaryState = bindPrimaryAction(primary);
  const steer = {
    subscribe: primary.subscribe,
    availability() {
      const verdict = primary.verdict("steer");
      return verdict.available && props.deliveryHint?.()?.steer
        ? { available: true as const }
        : {
          available: false as const,
          reason: verdict.reason ?? "No active turn to steer",
        };
    },
    async run() {
      await activate("steer");
      return { kind: "shown" as const };
    },
  };
  const refusal = () => {
    const last = lastRefusal();
    if (!last) return;
    primaryState(); // The pending reservation is an external owner signal.
    if (primary.verdict(last.source).reason === last.reason) return last.reason;
  };
  createEffect(refusal, (reason, previous) => {
    if (!reason && previous) setRefusal(undefined);
  });
  const progress = () =>
    props.progress?.() || (pending() ? "Sending" : undefined);
  const announcement = () => armed() ? submitTitle() : progress() ?? refusal();
  ownedCommand(ports, {
    id: "prompt.focus",
    title: "Focus prompt",
    category: "Prompt",
    enabled: editable,
    run: () => ctx.focus(),
  });
  ownedCommand(ports, {
    id: "prompt.submit",
    title: "Send prompt",
    description:
      "Prompt - send this draft, or queue it next if a reply is running.",
    category: "Prompt",
    enabled: editable,
    // Keymap owns routing, not admission: even a refused Enter is consumed.
    run: ({ shortcut }) =>
      shortcut?.toLowerCase() === "enter"
        ? activate("enter")
        : activate("shortcut"),
  });
  ownedCommand(ports, {
    id: "prompt.newline",
    title: "Insert newline",
    category: "Prompt",
    enabled: editable,
    run: () => {
      const range = ctx.selection();
      text?.select(apply({ kind: "replace", range, text: "\n" }, range));
    },
  });
  ownedCommand(ports, {
    id: "session.interrupt",
    name: "interrupt",
    arguments: {
      type: "object",
      optional: true,
      properties: { confirm: { type: "boolean", optional: true } },
    },
    title: "Interrupt session",
    description:
      "Current reply - interrupt the response. If it has not started, return the message to the composer.",
    category: "Session",
    enabled: () => primary.verdict("interrupt").available,
    run: async (_context, args?: { confirm?: boolean }) => {
      if (!args?.confirm) return await activate("interrupt");
      if (Date.now() < deadline) {
        deadline = 0;
        clearTimeout(timer);
        setArmed(false);
        await activate("interrupt");
      } else {
        deadline = Date.now() + INTERRUPT_WINDOW_MS;
        setArmed(true);
        timer = setTimeout(() => {
          deadline = 0;
          setArmed(false);
        }, INTERRUPT_WINDOW_MS);
      }
    },
  });
  ownedCommand(ports, {
    id: "session.escape.reset",
    title: "Reset interrupt sequence",
    category: "Session",
    run: () => {
      deadline = 0;
      clearTimeout(timer);
      setArmed(false);
    },
  });
  onSettled(() => {
    const window = text?.root()?.ownerDocument.defaultView;
    window?.addEventListener("blur", primary.cancelEnter);
    releases.push(keyboard.onLayerClose("session.escape.reset"));
    const focused = () => ctx.focused();
    releases.push(
      keyboard.keymap.bind({
        id: "prompt.newline",
        command: "prompt.newline",
        key: "Shift+Enter",
        inPrompt: true,
        ctx: "prompt",
      }, focused),
    );
    releases.push(
      keyboard.keymap.bind({
        id: "prompt.submit",
        command: "prompt.submit",
        key: "Enter",
        inPrompt: true,
        ctx: "prompt",
      }, focused),
    );
    releases.push(
      keyboard.keymap.bind({
        id: "session.interrupt",
        command: "session.interrupt",
        args: { confirm: true },
        key: "Escape",
        inPrompt: true,
        ctx: "prompt",
        desc: "Press twice to interrupt",
      }),
    );
    if (!ports.keyboard) releases.push(keyboard.start());
    return () => {
      active = false;
      primary.cancelEnter();
      window?.removeEventListener("blur", primary.cancelEnter);
      for (const release of releases) release();
      clearTimeout(timer);
    };
  });
  return (
    <form
      ref={contextTarget(() => ({
        kind: "composer",
        area: true,
        data: undefined,
      }))}
      class={["otk-prompt", { "is-collapsed": collapsed() }]}
      aria-label="Composer"
      aria-busy={pending() || features.some((feature) => feature.pending?.())
        ? "true"
        : "false"}
      aria-description={pending()
        ? "Preparing or sending prompt..."
        : features.some((feature) => feature.pending?.())
        ? "Loading message settings..."
        : undefined}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        interact(() =>
          ctx.acceptFiles(Array.from(event.dataTransfer?.files || []))
        );
      }}
      onSubmit={(event) => event.preventDefault()}
    >
      <span class="otk-prompt-announcement" role="status">
        {announcement()}
      </span>
      <label id="otk-prompt-label">
        {features.find((feature) => feature.label)?.label?.() ?? "Prompt"}
      </label>
      <div class="otk-prompt-reveal" inert={collapsed()}>
        <div
          class={["otk-prompt-field", {
            "has-corner": features.some((feature) => feature.corner),
          }]}
        >
          <div class="otk-prompt-body">
            {completion.beforeInput?.()}
            <For each={features}>{(feature) => feature.beforeInput?.()}</For>
            <Chips
              chips={props.value.chips}
              onOpen={openChip}
              onRemove={removeChip}
            />
            <PromptText
              control={(control) => text = control}
              editable={editable()}
              labelID="otk-prompt-label"
              placeholder={features.find((feature) => feature.placeholder)
                ?.placeholder?.() ??
                "Ask for a change, @ to add files, / for commands"}
              value={props.value}
              edit={apply}
              caret={setCaret}
              pill={(chip) => (
                <PromptPill
                  chip={chip()}
                  onOpen={openChip}
                  onRemove={removeChip}
                />
              )}
              onPaste={(event) => {
                event.preventDefault();
                if (!editable()) return;
                for (const feature of features) {
                  if (feature.paste) {
                    interact(() => feature.paste!(event));
                    break;
                  }
                }
              }}
              onBlur={primary.cancelEnter}
              onKeyDown={(event) => {
                if (!editable()) return;
                if (completion.key?.(event)) return;
                for (const feature of features) {
                  if (feature.key?.(event)) return;
                }
              }}
            />
          </div>
          <Show when={features.some((feature) => feature.corner)}>
            <div class="otk-prompt-corner">
              <For each={features}>{(feature) => feature.corner?.()}</For>
            </div>
          </Show>
        </div>
      </div>
      <div class="otk-prompt-actions">
        {(() => {
          const settings = (form: "bar" | "popover" | "measure") => (
            <div
              class={["otk-prompt-context", {
                "is-in-popover": form === "popover",
              }]}
              role={form === "measure" ? undefined : "group"}
              aria-label={form === "measure" ? undefined : SETTINGS_LABEL}
            >
              <Show
                when={features.some((feature) => feature.settings)}
                fallback={
                  <>
                    <PromptSetting>
                      {selectionLabel(
                        ctx.nextSelection().agent.value,
                        "Default agent",
                      )}
                    </PromptSetting>
                    <PromptSetting>
                      <ModelLabel
                        provider={ctx.nextSelection().model.providerName}
                        name={ctx.nextSelection().model.name}
                      />
                    </PromptSetting>
                  </>
                }
              >
                <For each={features}>
                  {(feature) =>
                    form === "measure"
                      ? feature.settingsFace?.()
                      : feature.settings?.()}
                </For>
              </Show>
            </div>
          );
          return (
            <OverflowRow
              class="otk-prompt-fitted-slots"
              splitAt={SETTINGS_KEY}
              items={toolbarItems()}
              required={[SETTINGS_KEY]}
              grow={SETTINGS_KEY}
              singleLine
              scrollRequired={false}
              measure={(item) =>
                item.key === SETTINGS_KEY
                  ? settings("measure")
                  : <span class="otk-icon-button" />}
              compactMeasure={() => <span class="otk-icon-button" />}
              more={(keys) => {
                let menu!: PopoverControl;
                return (
                  <Menu
                    label="More actions"
                    tooltip="Composer actions - open tools that do not fit in the toolbar."
                    trigger={<MoreIcon />}
                    triggerClass="otk-icon-button"
                    control={(control) => menu = control}
                  >
                    <For
                      each={toolbarActions().filter((action) =>
                        keys().includes(action.key)
                      )}
                      keyed={(action) => action.key}
                    >
                      {(action) => (
                        <PromptActionButton
                          action={action()}
                          form="menu"
                          onShown={() => menu.close()}
                        />
                      )}
                    </For>
                  </Menu>
                );
              }}
            >
              {(item, compact) =>
                item().action
                  ? <PromptActionButton action={item().action!} form="bar" />
                  : (
                    <Show when={compact()} fallback={settings("bar")}>
                      <Popover
                        label={SETTINGS_LABEL}
                        tooltip="Composer settings - show typing, send and display options for the prompt."
                        title={SETTINGS_LABEL}
                        trigger={<SettingsIcon />}
                        triggerClass="otk-icon-button"
                        size="content"
                      >
                        {settings("popover")}
                      </Popover>
                    </Show>
                  )}
            </OverflowRow>
          );
        })()}
        <div class="otk-prompt-steer-slot">
          <Show
            when={editable() && props.value.mode === "normal" &&
              primaryState().mode === "send" && primaryState().available &&
              props.deliveryHint?.()?.steer}
          >
            <ActionButton
              action={steer}
              class="otk-button"
              tooltip="Steers at the next model step"
            >
              Steer
            </ActionButton>
          </Show>
        </div>
        <div class={["otk-prompt-send-slot", { "is-join": collapsed() }]}>
          <PrimaryAction
            state={collapsed()
              ? { ...joinAction, available: !props.suspended }
              : primaryState()}
            armed={!collapsed() && armed()}
            progress={collapsed() ? undefined : progress()}
            class={collapsed()
              ? "otk-primary otk-join-conversation"
              : "otk-primary otk-send-button"}
            tooltip={collapsed()
              ? "Child conversation - open the composer to send a message here."
              : armed()
              ? submitTitle()
              : primaryState().mode === "stop"
              ? [
                ports.commands.metadata("session.interrupt")?.description,
                hints.keys("session.interrupt") &&
                `Press ${hints.keys("session.interrupt")} twice to interrupt.`,
              ].filter(Boolean).join(" ")
              : hints.tooltip("prompt.submit")}
            description={collapsed() ? undefined : [
              refusal() !== primaryState().reason ? refusal() : undefined,
              primaryState().mode === "send" && props.value.mode === "normal"
                ? props.deliveryHint?.()?.text
                : undefined,
            ].filter(Boolean).join(". ")}
            onInvoke={() => {
              if (props.suspended) return;
              if (collapsed()) setJoined(true);
              else void activate("button");
            }}
          >
            {collapsed()
              ? JOIN_LABEL
              : primaryState().mode === "stop"
              ? <StopIcon />
              : <SendIcon />}
          </PrimaryAction>
        </div>
      </div>
      <Show when={!collapsed()}>
        <For each={features}>{(feature) => feature.overlay?.()}</For>
      </Show>
    </form>
  );
}
