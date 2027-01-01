// SPDX-License-Identifier: LGPL-3.0-only
import { type ComponentProps, createMemo, onSettled } from "solid-js";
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
} from "../../keyboard/context.tsx";
import type {
  ComposerBindings,
  PromptRegistry,
} from "../../registries/prompt.ts";
import { bindComposerSelection } from "../../features/prompt/catalog.ts";
import { terminalDockID } from "../../features/terminal/Terminal.tsx";
import { entityKey } from "@otk/protocol";
import { agentColor } from "../../theme/agent-color.ts";
import { selectionLabel } from "./labels.tsx";
import { composerTerminalState } from "./terminal-state.ts";
import type ListPicker from "../ListPicker.tsx";
import type ControlsGroup from "./footer/ControlsGroup.tsx";
import type SettingsGroup from "./footer/SettingsGroup.tsx";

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
  ctx: ComposerBindings,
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
      dismiss: () => owner?.closePicker(kind),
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
    // A failed catalog is announced by its owner, the directory catalog
    // (addendum 2), not again by the picker that shows it.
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
  const terminals = () =>
    composerTerminalState(
      ctx.entities?.()?.get(entityKey("session", ctx.sessionID()))?.terminals,
    );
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

  const permissionPolicy = createMemo(() => ctx.permissionPolicy?.());
  const permissions: NonNullable<
    ComponentProps<typeof SettingsGroup>["permissions"]
  > = {
    get on() {
      return permissionPolicy()?.on ?? false;
    },
    get selected() {
      return permissionPolicy()?.selected ?? null;
    },
    get requested() {
      return permissionPolicy()?.requested;
    },
    get scope() {
      return permissionPolicy()?.scope ?? "this session and its helpers";
    },
    get ready() {
      return permissionPolicy()?.ready ?? false;
    },
    get unresolved() {
      return permissionPolicy()?.unresolved;
    },
    get readOnly() {
      return permissionPolicy()?.readOnly;
    },
    onChoose(choice) {
      void permissionPolicy()?.onChoose(choice).catch(ctx.fail);
    },
  };
  const modeLabel = () =>
    selectionLabel(
      selection().agent.name ?? selection().agent.value,
      "Default agent",
    );
  function modelFace() {
    const { providerName, name } = selection().model;
    const slot = name ? undefined : owner?.activeSlotLabel?.();
    return {
      provider: providerName,
      name: name ?? (slot ? `${slot} (default model)` : "Default model"),
    };
  }
  const modelLabel = () => {
    const { provider, name } = modelFace();
    return [provider, name].filter(Boolean).join(" ");
  };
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
      get pluginControls() {
        return ctx.pluginControls?.();
      },
      get permissions() {
        if (registry.composerHas("permissions") && permissionPolicy()) {
          return permissions;
        }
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
        onChoose: (value: string) => owner?.chooseAgent(value),
        onRetry: retryAgents,
        onFocusInput: () => ctx.focus("pick"),
      },
      agent: {
        get provider() {
          return modelFace().provider;
        },
        get model() {
          return modelFace().name;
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
            (owner.modelPicker().tag === "choices" ||
              owner.state.models.tag !== "unsupported");
        },
        get phase() {
          return owner?.modelPicker().tag === "choices"
            ? "ready"
            : owner?.state.models.tag ?? "unsupported";
        },
        get choices() {
          return owner?.modelPicker().rows ?? [];
        },
        get selected() {
          return owner?.selectedModelKey();
        },
        openIntent: open("model"),
        onChoose: (
          model: import("@otk/protocol").ModelRef,
          slot?: string,
          defaultOffer?: true,
        ) => {
          if (slot && owner?.pickSlottedModel) {
            owner.pickSlottedModel(slot, model, defaultOffer);
          } else {
            owner?.pickModel(model);
          }
        },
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
          onChoose: owner.chooseVariant,
          onRetry: retryModels,
          onFocusInput: () => ctx.focus("pick"),
        };
      },
      get owner() {
        return ctx.props.owner;
      },
      get onOpenDrain() {
        return ctx.props.onOpenOwnerDrain;
      },
      get ownerDetails() {
        return ctx.props.ownerDetails;
      },
      get onManageProviders() {
        return ctx.props.onManageOwnerProviders;
      },
    } satisfies ComponentProps<typeof SettingsGroup>,
    get attach() {
      return withAttach && !ctx.collapsed() ? attach : undefined;
    },
    terminal: withTerminal
      ? {
        get present() {
          return terminals().present;
        },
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
          return terminals().hint ?? hints.tooltip(terminalCommand);
        },
        focused: ctx.focused,
        onToggle: () => {
          if (!terminalEnabled()) return;
          void toggleTerminal.run().then((outcome) => {
            if ("feedback" in outcome) report(outcome.feedback);
          }, report);
        },
      }
      : undefined,
  };
}
