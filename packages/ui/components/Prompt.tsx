// SPDX-License-Identifier: LGPL-3.0-only
import type { ComposerFocusEvent } from "../keyboard/focus.ts";
import "./Prompt.css" with { type: "text" };
import type { PromptTextControl } from "./prompt/PromptText.tsx";
import ComposerField from "./prompt/ComposerField.tsx";
import ComposerNotices from "./prompt/ComposerNotices.tsx";
import ActionButton from "./ActionButton.tsx";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onSettled,
  Show,
} from "solid-js";
import {
  type Chip,
  type Draft,
  type DraftChange,
  hasDraftContent,
  serialize,
} from "./prompt/model.ts";
import { createCompletion } from "./prompt/Completion.tsx";
import { useUiRegistries } from "../registries/context.tsx";
import {
  type ComposerBindings,
  mergePromptPorts,
  type PromptProps,
} from "../registries/prompt.ts";
import {
  commandHints,
  ownedCommand,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";
import { createKeyboard } from "../keyboard/dispatcher.ts";
import { type SessionPorts, useSessionPorts } from "../registries/session.tsx";
import {
  composerLabel,
  type ComposerSource,
  createComposerAction,
  createDraftEdits,
  createInterruptConfirmation,
  draftCaret,
  type DraftEdit,
  type DraftSelection,
  operationNotice,
  type StopMode,
  submitComposerDraft,
} from "@otk/client";
import { contextTarget } from "./context-target.ts";
import { bindPrimaryAction } from "../state/primary-action.ts";
import ComposerFooter from "./prompt/footer/ComposerFooter.tsx";
import { bindComposerFooter } from "./prompt/footer-binding.ts";
import {
  composerAnnouncementProgress,
  composerPlaceholder,
  composerSendSource,
  editorIsReady,
  insertComposerNewline,
  submitControlHelp,
  submitRoute,
} from "./prompt/composer-rules.ts";
import {
  composerReveal,
  observeComposerVisibility,
} from "./prompt/focus-visibility.ts";
import { captureDraftSettlement } from "./prompt/draft-settlement.ts";

const JOIN_LABEL = "Join the conversation";
const joinAction = {
  label: JOIN_LABEL,
  visible: true,
  available: true,
  pending: false,
} as const;

/** Input and submission lifetime; concrete prompt concepts are injected features. */
export default function Composer(
  props: PromptProps,
): import("solid-js").Element {
  const session = useSessionPorts();
  const collapsed = () => !!props.collapsed;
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
  // Live edits follow the shown draft; async operations capture their writer.
  const write = props.onChange;
  const edits = createDraftEdits(write);
  const ports = useCommandPorts();
  const keyboard = ports.keyboard ??
    createKeyboard(ports.commands, (error) => ctx.fail(error));
  const focusOwner = keyboard.focusOwner;
  const home = () => {
    const element = text?.root();
    if (!editable() || props.value.editor || !element?.isContentEditable) {
      return;
    }
    return {
      element,
      toEnd: () => {
        if (!text?.hasPendingPlacement()) {
          text?.select(draftCaret(props.value.input.length));
        }
      },
    };
  };
  let focusBinding: ReturnType<typeof focusOwner.bindComposerFocus> | undefined;
  let visibility: ReturnType<typeof observeComposerVisibility> | undefined;
  const focus = (event: ComposerFocusEvent) => focusBinding?.request(event);
  onSettled(() => {
    const stop = ports.keyboard
      ? undefined
      : keyboard.start(document, () => true);
    const binding = focusOwner.bindComposerFocus(home, (empty) => {
      visibility?.sample();
      if (empty && shown) focus("visible");
    });
    focusBinding = binding;
    return () => {
      binding.release();
      stop?.();
    };
  });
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
  const writeDraft = (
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
  const settleDraft: ComposerBindings["settleDraft"] = (update, caret) => {
    edits.settle(update);
    return writeDraft(update, caret);
  };
  const captureDraftWriter = () => captureDraftSettlement(props, edits.settle);
  const change: ComposerBindings["change"] = (update, caret) =>
    props.suspended ? write((draft) => draft) : writeDraft(update, caret);
  const apply = (edit: DraftEdit, before: DraftSelection) => {
    if (!editable()) return before;
    primary.input(edit.kind === "replace" ? edit.text : null);
    setRefusal(undefined);
    return edits.apply(edit, before);
  };
  const ctx: ComposerBindings = mergePromptPorts(
    session,
    {
      commands: ports.commands,
      keyboard,
      own: (release) => releases.push(release),
      mount: (setup) => onSettled(setup),
      props,
      onSubmit: props.onSubmit,
      change,
      settleDraft,
      captureDraftWriter,
      caret,
      active: () => active,
      collapsed,
      selection,
      focus,
      focused: () =>
        editable() && !text?.composing() &&
        document.activeElement === text?.root() &&
        !props.value.editor,
      nextSelection: (draft = props.value) => footer.selection(draft),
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
    } satisfies Omit<ComposerBindings, keyof SessionPorts>,
  );
  const registry = useUiRegistries().prompt;
  const footer = bindComposerFooter(ctx, registry);
  const features = registry.create(ctx);
  const actions = features.flatMap((feature) =>
    feature.action ? [feature.action()] : []
  );
  const extensionActions = createMemo(() =>
    actions.filter((action) => !action.needsInput || !collapsed())
  );
  const hasExtensionActions = createMemo(() => extensionActions().length > 0);
  const removeChip = (chip: Chip) =>
    text?.select(apply({ kind: "remove", id: chip.id }, selection()));
  const openChip = (chip: Chip) =>
    features.find((feature) => feature.openChip)?.openChip?.(
      chip,
      () => removeChip(chip),
    );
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
  let shown = false;
  function visibilityChanged(visible: boolean, attention = false) {
    const reveal = composerReveal(shown, visible, attention);
    shown = reveal.visible;
    if (reveal.focus) focus("visible");
  }
  const focusEditor = createMemo(() =>
    editorIsReady(editable(), props.value.editor) ? text?.root() : undefined
  );
  createEffect(
    focusEditor,
    (editor) => {
      visibilityChanged(false);
      visibility = editor
        ? observeComposerVisibility(editor, visibilityChanged)
        : undefined;
      const observation = visibility;
      return () => observation?.disconnect();
    },
  );
  const facts = (draft: PromptProps["value"]) => ({
    active,
    suspended: !editable(),
    connected: props.connected && !props.sendingUnavailable,
    sendingUnavailable: props.sendingUnavailable,
    ledgerAdmittable: (props.canEnqueue ?? true) && !props.sendingUnavailable &&
      !features.some((feature) => feature.requiresConnection?.()),
    supported:
      features.map((feature) => feature.enabled?.()).find((value) =>
        value !== undefined
      ) ?? ctx.supports("prompt"),
    stopSupported: ctx.supports("prompt"),
    content: hasDraftContent(draft),
    normal: draft.mode === "normal",
    chips: draft.chips,
    ...props.activity(),
  });
  const primary = createComposerAction({
    facts,
    progress: () => props.submitProgress?.(),
    delivery: props.deliveryVerdict,
    draft: () => props.value,
    local: (draft) => {
      for (const feature of features) {
        const command = feature.localCommand?.(draft);
        if (command) return command;
      }
    },
    prepare: ctx.ready,
    send: (draft, activation, delivery) =>
      submitComposerDraft(
        {
          features,
          capture: (value) => props.captureSend?.(value),
          serialize,
          selection: ctx.nextSelection,
          send: (...sent) => props.onSubmit(...sent),
          fail: ctx.fail,
        },
        draft,
        activation,
        delivery,
      ),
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
  const activate = (
    source: ComposerSource,
    options?: { stopMode?: StopMode },
  ) => primary.activate(source, options).catch(ctx.fail);
  const interruption = createInterruptConfirmation({
    interrupt: () => activate("interrupt", { stopMode: "recall-first" }),
    armed: setArmed,
  });
  // Draft custody can publish without replacing the text. Only a replacement
  // invalidates Enter here; native edit intents already go through input().
  createEffect(() => props.value.input, (input, previous) => {
    if (previous !== undefined && input !== previous) primary.cancelEnter();
  });
  createEffect(() => !editable() || !!props.value.editor, (unavailable) => {
    if (unavailable) primary.cancelEnter();
  });
  const primaryState = createMemo(bindPrimaryAction(primary));
  const stoppingControl = () => !collapsed() && primaryState().mode === "stop";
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
    composerAnnouncementProgress(props.progress?.(), pending());
  const announcement = () => armed() ? submitTitle() : progress() ?? refusal();
  ownedCommand(ports, {
    id: "prompt.focus",
    title: "Focus prompt",
    category: "Prompt",
    enabled: editable,
    run: () => ctx.focus("explicit"),
  });
  ownedCommand(ports, {
    id: "prompt.submit",
    title: "Send prompt",
    description:
      "Prompt - send this draft, or queue it next if a reply is running.",
    category: "Prompt",
    enabled: editable,
    // Keymap owns routing, not admission: even a refused Enter is consumed.
    run: ({ shortcut }) => activate(composerSendSource(shortcut)),
  });
  ownedCommand(ports, {
    id: "prompt.steer",
    title: "Steer: send to the running agent now",
    category: "Prompt",
    availability: () => primaryState().steerOffer,
    run: () => activate("steer"),
  });
  ownedCommand(ports, {
    id: "prompt.newline",
    title: "Insert newline",
    category: "Prompt",
    enabled: editable,
    run: () => {
      const range = ctx.selection();
      text?.select(apply(insertComposerNewline(range), range));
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
      await interruption.press();
    },
  });
  ownedCommand(ports, {
    id: "session.escape.reset",
    title: "Reset interrupt sequence",
    category: "Session",
    run: interruption.reset,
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
      interruption.dispose();
    };
  });
  function allowDrop(event: Event) {
    event.preventDefault();
  }
  function drop(event: DragEvent) {
    event.preventDefault();
    interact(() =>
      ctx.acceptFiles(Array.from(event.dataTransfer?.files || []))
    );
  }
  function paste(event: ClipboardEvent) {
    event.preventDefault();
    if (!editable()) return;
    for (const feature of features) {
      if (feature.paste) {
        interact(() => feature.paste!(event));
        break;
      }
    }
  }
  function keyDown(event: KeyboardEvent) {
    if (!editable()) return;
    if (completion.key?.(event)) return;
    for (const feature of features) {
      if (feature.key?.(event)) return;
    }
  }
  function invokeSubmit() {
    const route = submitRoute(
      !!props.suspended,
      collapsed(),
      primaryState().mode,
    );
    if (!route) return;
    if (route === "join") {
      props.onJoin?.();
      focus("join");
      return;
    }
    if (route === "button") focus("send");
    void activate(route);
  }
  return (
    <form
      ref={contextTarget(() => ({
        kind: "composer",
        area: true,
        data: undefined,
      }))}
      class={["otk-prompt", { "is-collapsed": collapsed() }]}
      aria-label="Composer"
      aria-busy={pending() || footer.pending() ||
          features.some((feature) => feature.pending?.())
        ? "true"
        : "false"}
      aria-description={pending()
        ? "Preparing or sending prompt..."
        : footer.pending() || features.some((feature) => feature.pending?.())
        ? "Loading message settings..."
        : undefined}
      onDragOver={allowDrop}
      onDrop={drop}
      onSubmit={allowDrop}
    >
      <ComposerNotices announcement={announcement()} />
      <ComposerField
        collapsed={collapsed()}
        label={features.find((feature) => feature.label)?.label?.() ?? "Prompt"}
        hasCorner={features.some((feature) => feature.corner)}
        completion={completion.beforeInput?.()}
        beforeInput={
          <For each={features}>{(feature) => feature.beforeInput?.()}</For>
        }
        corner={<For each={features}>{(feature) => feature.corner?.()}</For>}
        onOpen={openChip}
        onRemove={removeChip}
        text={{
          control: (control) => text = control,
          get editable() {
            return editable();
          },
          get placeholder() {
            return composerPlaceholder(
              features.find((feature) => feature.placeholder)?.placeholder?.(),
            );
          },
          get value() {
            return props.value;
          },
          edit: apply,
          caret: setCaret,
          onPaste: paste,
          onBlur: primary.cancelEnter,
          onRepaint: (prior, apply) => focusBinding?.repaint(prior, apply),
          onKeyDown: keyDown,
        }}
      />
      <ComposerFooter
        settings={footer.settings}
        attach={footer.attach}
        terminal={footer.terminal}
        collapsed={collapsed()}
        extensionActions={hasExtensionActions()
          ? (
            <For each={extensionActions()}>
              {(action) =>
                "control" in action
                  ? (
                    <ActionButton
                      action={action.control}
                      class="otk-icon-button"
                      label={action.label()}
                      title={action.label()}
                    >
                      {action.icon()}
                    </ActionButton>
                  )
                  : action.disclosure("bar")}
            </For>
          )
          : undefined}
        submit={{
          get state() {
            return collapsed()
              ? { ...joinAction, available: !props.suspended }
              : primaryState();
          },
          get join() {
            return collapsed();
          },
          get stop() {
            return stoppingControl();
          },
          get armed() {
            return !collapsed() && armed();
          },
          get tooltip() {
            if (collapsed()) {
              return "Child conversation - open the composer to send a message here.";
            }
            if (stoppingControl()) {
              return submitControlHelp(
                armed(),
                submitTitle(),
                ports.commands.metadata("session.interrupt")?.description,
                hints.keys("session.interrupt"),
                props.commandProgress?.(),
              );
            }
            const hint = primaryState().sendHint;
            const key = hints.keys("prompt.submit");
            const help = hint
              ? [hint, key && `Press ${key} to queue.`].filter(Boolean).join(
                " ",
              )
              : hints.tooltip("prompt.submit");
            return submitControlHelp(
              armed(),
              submitTitle(),
              help,
              undefined,
              props.commandProgress?.(),
            );
          },
          get description() {
            return collapsed() || stoppingControl() ||
                refusal() === primaryState().reason
              ? undefined
              : refusal();
          },
          onInvoke: invokeSubmit,
        }}
      />
      <Show when={!collapsed()}>
        <For each={features}>{(feature) => feature.overlay?.()}</For>
      </Show>
    </form>
  );
}
