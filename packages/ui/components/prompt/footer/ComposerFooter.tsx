// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, type Element, onSettled, Show } from "solid-js";
import {
  agentIdentity,
  type CommandAvailability,
  type ComposerPickerKind,
  effectiveSelection,
  type SelectionField,
  selectionProvenance,
} from "@otk/client";
import {
  commandHints,
  ownedCommand,
  useOperationReporter,
} from "../../../keyboard/context.tsx";
import type {
  PromptContext,
  PromptRegistry,
} from "../../../registries/prompt.ts";
import { bindComposerSelection } from "../../../features/prompt/catalog.ts";
import { terminalDockID } from "../../../features/terminal/Terminal.tsx";
import { agentColor } from "../../../theme/agent-color.ts";
import { selectionLabel } from "../labels.tsx";
import type ListPicker from "../../ListPicker.tsx";
import ControlsGroup from "./ControlsGroup.tsx";
import SettingsGroup from "./SettingsGroup.tsx";
import "./ComposerFooter.css" with { type: "text" };

function applied(field: SelectionField<unknown>): string | undefined {
  if (field.userChosen || field.value === undefined) return undefined;
  return field.source === "configured" ? "agent default" : "catalog default";
}

function provenance(field: SelectionField<unknown>): string {
  const source = selectionProvenance(field.source);
  return source ? ` (${source})` : "";
}

/** Bind the existing owners once for the prompt's complete mounted lifetime. */
export function bindComposerFooter(
  ctx: PromptContext,
  registry: PromptRegistry,
) {
  const hints = commandHints(ctx);
  const owner = registry.composerHas("pickers")
    ? bindComposerSelection(ctx)
    : undefined;
  const selection = owner?.selection ??
    ((draft = ctx.props.value) =>
      effectiveSelection(draft, { context: ctx.props.context, agents: [] }));
  const editable = () => !ctx.collapsed() && !ctx.props.suspended;
  const enabled = () => editable() && ctx.props.connected;
  const effortVisible = () => {
    const s = selection();
    return s.applies.variant &&
      (s.variantSelectable || s.variant.value !== undefined ||
        !!owner && !!s.model.value &&
          (owner.state.models.tag === "first-loading" ||
            owner.state.models.tag === "failed"));
  };
  const effortEnabled = () =>
    enabled() && effortVisible() &&
    owner?.state.models.tag !== "unsupported";
  const open = (kind: ComposerPickerKind) => {
    const request: NonNullable<
      ComponentProps<typeof ListPicker>["openIntent"]
    > = {
      get reason() {
        return owner?.state.picker?.kind === kind
          ? owner.state.picker.reason
          : undefined;
      },
      request: (reason) => owner?.openPicker(kind, reason),
    };
    return request;
  };
  if (owner) {
    for (
      const [id, title, delta] of [["agent.cycle", "Next agent", 1], [
        "agent.cycle.reverse",
        "Previous agent",
        -1,
      ]] as const
    ) {
      ownedCommand(ctx, {
        id,
        title,
        category: "Prompt",
        enabled: () => enabled() && owner.agentPicker().tag === "choices",
        run: () => owner.cycleAgent(delta),
      });
    }
    for (
      const [kind, id, title, description, order, available] of [
        [
          "mode",
          "agent.choose",
          "Choose agent",
          "Agent - choose which agent will answer this prompt.",
          0,
          () => owner.state.agents.tag !== "unsupported",
        ],
        [
          "model",
          "model.choose",
          "Choose model",
          "Model - choose which model the agent uses.",
          10,
          () => owner.state.models.tag !== "unsupported",
        ],
        [
          "effort",
          "variant.choose",
          "Choose variant",
          "Model variant - choose how the selected model runs.",
          undefined,
          effortEnabled,
        ],
      ] as const
    ) {
      ownedCommand(ctx, {
        id,
        title,
        description,
        category: "Prompt",
        context: order === undefined ? undefined : { kind: "composer", order },
        enabled: () => enabled() && available(),
        run: () => owner.openPicker(kind, "keyboard"),
      });
    }
    ownedCommand(ctx, {
      id: "variant.cycle",
      title: "Next variant",
      category: "Prompt",
      enabled: () =>
        enabled() && owner.catalogKnown() && selection().variantSelectable,
      run: owner.cycleVariant,
    });
    onSettled(() => {
      const cycleInTextBox = () =>
        ctx.focused() && ctx.prefs().composerTab === "switch-agent";
      const releases = [
        ctx.keyboard.keymap.bind({
          id: "agent.cycle",
          command: "agent.cycle",
          key: "Tab",
          inPrompt: true,
          ctx: "prompt",
        }, cycleInTextBox),
        ctx.keyboard.keymap.bind({
          id: "agent.cycle.reverse",
          command: "agent.cycle.reverse",
          key: "Shift+Tab",
          inPrompt: true,
          ctx: "prompt",
        }, cycleInTextBox),
        ctx.keyboard.keymap.bind({
          id: "model.choose",
          command: "model.choose",
          key: "Mod+'",
          inPrompt: true,
          ctx: "prompt",
        }, enabled),
        ctx.keyboard.keymap.bind({
          id: "variant.cycle",
          command: "variant.cycle",
          key: "Alt+T",
          inPrompt: true,
          ctx: "prompt",
        }, enabled),
      ];
      return () => releases.forEach((release) => release());
    });
    let lastFailure: string | undefined;
    ctx.own(owner.subscribe((state) => {
      const kind = state.picker?.kind;
      const catalog = kind === "mode"
        ? state.agents
        : kind
        ? state.models
        : undefined;
      const failure = catalog?.tag === "failed" ? catalog.cause : undefined;
      const key = failure && (failure.diagnosticID ?? failure.text);
      if (failure && key !== lastFailure) ctx.fail(failure);
      lastFailure = key;
    }));
  }

  let openAttach: (() => void) | undefined;
  const attachCommand = "prompt.attach";
  const withAttach = registry.composerHas("attach");
  const attachDisabledReason = () =>
    editable() ? undefined : "Attachments require an editable composer";
  if (withAttach) {
    ownedCommand(ctx, {
      id: attachCommand,
      title: "Attach files",
      description: "Attach files - choose files to add to this draft.",
      category: "Prompt",
      context: { kind: "composer", order: 30 },
      availability: (): CommandAvailability => {
        const reason = attachDisabledReason() ??
          (!openAttach
            ? "Attachments require an editable composer"
            : undefined);
        return reason ? { available: false, reason } : { available: true };
      },
      run: () => openAttach?.(),
    });
    ctx.mount(() =>
      ctx.keyboard.keymap.bind({
        id: attachCommand,
        command: attachCommand,
        key: "",
        inPrompt: true,
      })
    );
  }
  const attach = {
    get disabledReason() {
      return attachDisabledReason();
    },
    get hint() {
      return hints.tooltip(attachCommand);
    },
    registerOpener(open: () => void) {
      openAttach = open;
      return () => {
        if (openAttach === open) openAttach = undefined;
      };
    },
    onFiles(files: File[]) {
      void ctx.acceptFiles(files).catch(ctx.fail);
    },
    onClose: () => ctx.focus("attach-closed"),
  } satisfies NonNullable<ComponentProps<typeof ControlsGroup>["attach"]>;

  const report = useOperationReporter();
  const box = () => ctx.terminalBox?.();
  const terminalCommand = "prompt.terminal";
  const terminalEnabled = () => !ctx.props.suspended && !!box();
  const withTerminal = registry.composerHas("terminal");
  if (withTerminal) {
    ownedCommand(ctx, {
      id: terminalCommand,
      title: "Toggle terminal",
      description: "Session terminal - show or hide the terminal dock.",
      category: "Prompt",
      context: { kind: "composer", order: 31 },
      enabled: terminalEnabled,
      run: () => box()?.toggle(),
    });
  }
  const toggleTerminal = ctx.commands.control(terminalCommand, undefined, {
    target: { label: "Terminal" },
    shown: () => true,
    unshown: "The terminal box did not change.",
    recovery: "Try toggling the terminal box again",
  });

  const decision = () => ctx.approvals?.decision(ctx.sessionID());
  const policyOn = () => decision()?.enabled === true;
  const approvalTarget = () => {
    const target = ctx.approvalTarget?.();
    return target?.sessionID === ctx.sessionID() ? undefined : target;
  };
  const modeLabel = () =>
    selectionLabel(
      selection().agent.name ?? selection().agent.value,
      "Default agent",
    );
  const modelLabel = () =>
    [selection().model.providerName, selection().model.name ?? "Default model"]
      .filter(Boolean).join(" ");
  const effortLabel = () =>
    selectionLabel(selection().variant.value, "Default");
  const retryAgents = () => {
    void owner?.refreshAgents().catch(ctx.fail);
  };
  const retryModels = () => {
    void owner?.refreshModels().catch(ctx.fail);
  };
  return {
    selection,
    pending: () => owner?.state.pending ?? false,
    settings: {
      get permissions() {
        if (
          !registry.composerHas("permissions") || !ctx.approvals?.state.ready
        ) return;
        return {
          get on() {
            return policyOn();
          },
          get selected() {
            return decision()?.scope !== "session"
              ? "project" as const
              : policyOn()
              ? "auto" as const
              : "ask" as const;
          },
          get scope() {
            const title = approvalTarget()?.title;
            return title
              ? `${title} and its helpers`
              : "this session and its helpers";
          },
          onChoose: (choice: boolean | null) => {
            void ctx.commands.run("permission.auto", {
              ...approvalTarget(),
              choice,
            }).catch(ctx.fail);
          },
        };
      },
      mode: {
        get label() {
          return modeLabel();
        },
        get accessibleLabel() {
          return `Agent: ${modeLabel()}${provenance(selection().agent)}`;
        },
        get hint() {
          return [modeLabel(), hints.tooltip("agent.choose")].filter(Boolean)
            .join(" - ");
        },
        get applied() {
          return applied(selection().agent);
        },
        get color() {
          return agentColor(selection().agent.color);
        },
        get available() {
          return !ctx.collapsed() && !!owner &&
            owner.state.agents.tag !== "unsupported";
        },
        get phase() {
          return owner?.state.agents.tag ?? "unsupported";
        },
        get choices() {
          return (owner?.agentPicker().rows ?? []).map((agent) => ({
            key: agentIdentity(agent),
            value: agentIdentity(agent),
            label: selectionLabel(agent.name),
            description: agent.description,
            color: agentColor(agent.color),
          }));
        },
        get selected() {
          return selection().agent.value;
        },
        openIntent: open("mode"),
        onClose: () => owner?.closePicker("mode"),
        onChoose: (value: string) => owner?.chooseAgent(value),
        onRetry: retryAgents,
        onFocusInput: () => ctx.focus("pick"),
      },
      agent: {
        get provider() {
          return selection().model.providerName;
        },
        get model() {
          return selection().model.name;
        },
        get unavailable() {
          return selection().model.unavailable;
        },
        get accessibleLabel() {
          return `Model: ${modelLabel()}${provenance(selection().model)}`;
        },
        get hint() {
          return [modelLabel(), hints.tooltip("model.choose")].filter(Boolean)
            .join(" - ");
        },
        get applied() {
          return applied(selection().model);
        },
        get available() {
          return !ctx.collapsed() && !!owner &&
            owner.state.models.tag !== "unsupported";
        },
        get phase() {
          return owner?.state.models.tag ?? "unsupported";
        },
        get choices() {
          return owner?.modelPicker().rows ?? [];
        },
        get selected() {
          return owner?.selectedModelKey();
        },
        openIntent: open("model"),
        onClose: () => owner?.closePicker("model"),
        onChoose: (model: import("@otk/protocol").ModelRef) =>
          owner?.pickModel(model),
        onStar: (model: import("@otk/protocol").ModelRef) => {
          void owner?.toggleFavourite(model).catch(ctx.fail);
        },
        onRetry: retryModels,
        onFocusInput: () => ctx.focus("pick"),
      },
      get effort() {
        if (!owner || !effortVisible()) return;
        return {
          get label() {
            return effortLabel();
          },
          get hint() {
            return [
              hints.tooltip("variant.choose"),
              hints.keys("variant.cycle") &&
              `${
                hints.keys("variant.cycle")
              } cycles choices without opening the picker.`,
            ].filter(Boolean).join(" ");
          },
          get applied() {
            return applied(selection().variant);
          },
          get available() {
            return !ctx.collapsed() && owner.state.models.tag !== "unsupported";
          },
          get phase() {
            return owner.state.models.tag;
          },
          get choices() {
            return owner.catalogKnown() && selection().variantSelectable
              ? [
                {
                  key: "",
                  value: undefined,
                  label: "Default",
                  description: applied(selection().variant)
                    ? effortLabel()
                    : undefined,
                },
                ...selection().model.variants.map((value) => ({
                  key: value,
                  value,
                  label: selectionLabel(value),
                })),
              ]
              : [];
          },
          get selected() {
            return selection().variantChoice ?? "";
          },
          openIntent: open("effort"),
          onClose: () => owner.closePicker("effort"),
          onChoose: owner.chooseVariant,
          onRetry: retryModels,
          onFocusInput: () => ctx.focus("pick"),
        };
      },
      get owner() {
        return ctx.props.owner;
      },
    } satisfies ComponentProps<typeof SettingsGroup>,
    get attach() {
      return withAttach && !ctx.collapsed() ? attach : undefined;
    },
    terminal: withTerminal
      ? {
        get expanded() {
          return (box()?.mode ?? "closed") !== "closed";
        },
        get target() {
          return box() ? terminalDockID(ctx.sessionID()) : undefined;
        },
        get disabled() {
          return !terminalEnabled();
        },
        pending: false,
        get hint() {
          return hints.tooltip(terminalCommand);
        },
        focused: ctx.focused,
        onToggle: () => {
          if (!terminalEnabled()) return;
          void toggleTerminal.run().then((outcome) => {
            if (outcome.kind !== "shown") report(outcome.feedback);
          }, report);
        },
      }
      : undefined,
  };
}

export default function ComposerFooter(props: {
  binding: ReturnType<typeof bindComposerFooter>;
  collapsed: boolean;
  extensionActions?: Element;
  submit: ComponentProps<typeof ControlsGroup>["submit"];
}) {
  return (
    <>
      <Show when={props.extensionActions}>
        {(actions) => (
          <div
            class="otk-composer-extensions"
            role="group"
            aria-label="Composer extensions"
          >
            {actions()}
          </div>
        )}
      </Show>
      <div class={["otk-prompt-actions", { "is-collapsed": props.collapsed }]}>
        <SettingsGroup {...props.binding.settings} />
        <ControlsGroup
          attach={props.binding.attach}
          terminal={props.binding.terminal}
          submit={props.submit}
        />
      </div>
    </>
  );
}
