// SPDX-License-Identifier: LGPL-3.0-only
import { commandHints } from "../../keyboard/context.tsx";
import { tooltip } from "../../components/tooltip.ts";
import "./pickers.css" with { type: "text" };
import { agentColor } from "../../theme/agent-color.ts";
import { Match, onSettled, Show, Switch } from "solid-js";
import {
  agentIdentity,
  type ComposerCatalog,
  type SelectionField,
  selectionProvenance,
} from "@otk/client";
import type { ModelRef } from "@otk/protocol";
import type { PromptRegistry } from "../../registries/prompt.ts";
import { ownedCommand } from "../../keyboard/context.tsx";
import ListPicker, {
  type ListPickerControl,
  ListPickerFace,
  PickerStatus,
} from "../../components/ListPicker.tsx";
import { StarIcon } from "../../components/ChromeIcons.tsx";
import { bindComposerSelection } from "./catalog.ts";
import {
  ModelLabel,
  PromptSetting,
  selectionLabel,
} from "../../components/prompt/labels.tsx";

const pickerBusyCopy = {
  "first-loading": { agents: "Loading agents...", models: "Loading models..." },
  refreshing: "Updating...",
} as const;

/** One presentation rule for every projected field, including plain labels. */
function applied(field: SelectionField<unknown>): string | undefined {
  if (field.userChosen || field.value === undefined) return undefined;
  return field.source === "configured" ? "agent default" : "catalog default";
}

function provenance(field: SelectionField<unknown>): string {
  const source = selectionProvenance(field.source);
  return source ? ` (${source})` : "";
}

/** Render the client owner and bind its intents to the command/key/session ports. */
export function registerComposerPickers(prompt: PromptRegistry): void {
  prompt.register({
    id: "composer-pickers",
    create(ctx) {
      const hints = commandHints(ctx);
      const owner = bindComposerSelection(ctx), selection = owner.selection;
      let agentPicker!: ListPickerControl,
        modelPicker!: ListPickerControl,
        variantPicker: ListPickerControl | undefined;
      const enabled = () =>
        !ctx.collapsed() && !ctx.props.suspended && ctx.props.connected;
      const cycleInTextBox = () =>
        ctx.focused() && ctx.prefs().composerTab === "switch-agent";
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
      ownedCommand(ctx, {
        id: "agent.choose",
        title: "Choose agent",
        description: "Agent - choose which agent will answer this prompt.",
        category: "Prompt",
        context: { kind: "composer", order: 0 },
        enabled: () => enabled() && owner.state.agents.tag !== "unsupported",
        run: () => agentPicker.open(),
      });
      ownedCommand(ctx, {
        id: "model.choose",
        title: "Choose model",
        description: "Model - choose which model the agent uses.",
        category: "Prompt",
        context: { kind: "composer", order: 10 },
        enabled: () => enabled() && owner.state.models.tag !== "unsupported",
        run: () => modelPicker.open(),
      });
      ownedCommand(ctx, {
        id: "variant.choose",
        title: "Choose variant",
        description: "Model variant - choose how the selected model runs.",
        category: "Prompt",
        enabled: () =>
          enabled() && owner.catalogKnown() && selection().variantSelectable &&
          !!variantPicker,
        run: () => variantPicker!.open(),
      });
      ownedCommand(ctx, {
        id: "variant.cycle",
        title: "Next variant",
        category: "Prompt",
        enabled: () =>
          enabled() && owner.catalogKnown() && selection().variantSelectable,
        run: owner.cycleVariant,
      });
      onSettled(() => {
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
        return () => {
          for (const release of releases) release();
        };
      });
      const Status = (props: {
        catalog: ComposerCatalog<unknown>;
        retry: () => Promise<void>;
        kind: keyof typeof pickerBusyCopy["first-loading"];
        selectable: boolean;
      }) => {
        const progress = () =>
          props.catalog.tag === "first-loading"
            ? pickerBusyCopy[props.catalog.tag][props.kind]
            : props.catalog.tag === "refreshing" && props.selectable
            ? pickerBusyCopy[props.catalog.tag]
            : undefined;
        return (
          <PickerStatus role={progress() ? "status" : undefined}>
            <Switch>
              <Match when={progress()}>{progress()}</Match>
              <Match when={props.catalog.tag !== "unsupported"}>
                <Show when={!props.selectable}>
                  <span>
                    {props.catalog.tag === "failed"
                      ? "Choices unavailable"
                      : "No choices reported"}
                  </span>
                </Show>
                <button
                  {...tooltip(
                    "Agent and model list - fetch a fresh copy of the catalog.",
                  )}
                  type="button"
                  onClick={() => void props.retry().catch(ctx.fail)}
                >
                  {props.selectable ? "Refresh" : "Retry"}
                </button>
              </Match>
            </Switch>
          </PickerStatus>
        );
      };
      const observeFailure = (kind: "agents" | "models", open: () => void) => {
        let occurrence: string | undefined;
        let stop: (() => void) | undefined;
        const close = () => {
          stop?.();
          stop = undefined;
          occurrence = undefined;
        };
        ctx.own(close);
        return {
          onOpen() {
            close();
            const publish = () => {
              const state = owner.state[kind];
              if (state.tag !== "failed") return;
              const id = state.cause.diagnosticID ?? state.cause.text;
              if (id === occurrence) return;
              occurrence = id;
              ctx.fail(state.cause);
            };
            stop = owner.subscribe(publish);
            publish();
            open();
          },
          onClose: close,
        };
      };
      const agentObservation = observeFailure("agents", owner.openAgents);
      const modelObservation = observeFailure("models", owner.openModels);
      const agentLabel = () =>
        selectionLabel(
          selection().agent.name ?? selection().agent.value,
          "Default agent",
        );
      const agentTrigger = () => (
        <span class="otk-composer-agent otk-picker-label">{agentLabel()}</span>
      );
      const modelTrigger = () => (
        <ModelLabel
          class="otk-picker-label"
          emphasis
          provider={selection().model.providerName}
          name={selection().model.name}
        />
      );
      const variantLabel = () =>
        selectionLabel(selection().variant.value, "Default");
      const variantTrigger = () => (
        <span class="otk-picker-label">{variantLabel()}</span>
      );
      const agentFace = {
        class: "otk-composer-picker otk-agent-picker",
        triggerClass: "otk-picker-trigger",
      };
      const modelFace = {
        class: "otk-composer-picker otk-model-picker",
        triggerClass: "otk-picker-trigger otk-model-trigger",
      };
      const variantFace = {
        class: "otk-composer-picker otk-variant-picker",
        triggerClass: "otk-picker-trigger",
      };
      const settings = (inert: boolean) => (
        <>
          <Show
            when={!ctx.collapsed() && owner.state.agents.tag !== "unsupported"}
            fallback={
              <PromptSetting applied={!!applied(selection().agent)}>
                {agentLabel()}
              </PromptSetting>
            }
          >
            {inert
              ? <ListPickerFace {...agentFace}>{agentTrigger()}</ListPickerFace>
              : (
                <ListPicker
                  label="Choose agent"
                  tooltip={hints.tooltip("agent.choose")}
                  optionTooltip={(item) =>
                    `Agent ${item.label} - use this agent for the next prompt.`}
                  triggerLabel={`Agent: ${agentLabel()}${
                    provenance(selection().agent)
                  }`}
                  {...agentFace}
                  applied={applied(selection().agent)}
                  triggerColor={agentColor(selection().agent.color)}
                  trigger={agentTrigger()}
                  groups={[{
                    key: "agents",
                    items: (owner.agentPicker().rows ?? []).map((agent) => ({
                      key: agentIdentity(agent),
                      value: agentIdentity(agent),
                      label: selectionLabel(agent.name),
                      description: agent.description,
                      color: agentColor(agent.color),
                    })),
                  }]}
                  selected={selection().agent.value}
                  replaceList={owner.agentPicker().tag === "status"}
                  replacement={
                    <Status
                      catalog={owner.state.agents}
                      retry={owner.refreshAgents}
                      kind="agents"
                      selectable={false}
                    />
                  }
                  status={
                    <Status
                      catalog={owner.state.agents}
                      retry={owner.refreshAgents}
                      kind="agents"
                      selectable
                    />
                  }
                  control={(control) => {
                    agentPicker = control;
                  }}
                  {...agentObservation}
                  onPick={owner.chooseAgent}
                  focusAfterPick={ctx.focus}
                />
              )}
          </Show>
          <Show
            when={!ctx.collapsed() && owner.state.models.tag !== "unsupported"}
            fallback={
              <PromptSetting applied={!!applied(selection().model)}>
                <ModelLabel
                  provider={selection().model.providerName}
                  name={selection().model.name}
                />
              </PromptSetting>
            }
          >
            {inert
              ? <ListPickerFace {...modelFace}>{modelTrigger()}</ListPickerFace>
              : (
                <ListPicker<ModelRef>
                  label="Choose model"
                  tooltip={hints.tooltip("model.choose")}
                  optionTooltip={(item) =>
                    `Model ${item.label} - use this model for the next prompt.`}
                  triggerLabel={`Model: ${
                    selection().model.providerName
                      ? `${selection().model.providerName} `
                      : ""
                  }${selection().model.name ?? "Default model"}${
                    provenance(selection().model)
                  }`}
                  {...modelFace}
                  applied={applied(selection().model)}
                  trigger={modelTrigger()}
                  groups={(owner.modelPicker().rows ?? []).map((group) => ({
                    ...group,
                    items: group.items.map((item) => ({
                      key: item.key,
                      value: item.ref,
                      label: item.name,
                      description: item.subtitle,
                      search:
                        `${item.providerName} ${item.ref.provider} ${item.ref.model}`,
                      tag: item.free ? "Free" : undefined,
                      action: {
                        label: `${
                          item.favourite ? "Remove" : "Add"
                        } ${item.name} ${
                          item.favourite ? "from" : "to"
                        } favourites`,
                        tooltip: `Model favorite - ${
                          item.favourite ? "remove" : "add"
                        } ${item.name} ${
                          item.favourite ? "from" : "to"
                        } Favorites.`,
                        content: <StarIcon filled={item.favourite} />,
                        run: () => {
                          void owner.toggleFavourite(item.ref).catch(ctx.fail);
                        },
                      },
                    })),
                  }))}
                  selected={owner.selectedModelKey()}
                  search="Search models..."
                  replaceList={owner.modelPicker().tag === "status"}
                  replacement={
                    <Status
                      catalog={owner.state.models}
                      retry={owner.refreshModels}
                      kind="models"
                      selectable={false}
                    />
                  }
                  status={
                    <Status
                      catalog={owner.state.models}
                      retry={owner.refreshModels}
                      kind="models"
                      selectable
                    />
                  }
                  header={
                    <Show when={selection().model.unavailable}>
                      <PickerStatus>
                        {selection().model.providerName}/{selection().model
                          .name} — unavailable
                      </PickerStatus>
                    </Show>
                  }
                  control={(control) => {
                    modelPicker = control;
                  }}
                  {...modelObservation}
                  onPick={owner.pickModel}
                  focusAfterPick={ctx.focus}
                />
              )}
          </Show>
          <Show when={selection().applies.variant}>
            <Show
              when={!ctx.collapsed() && owner.catalogKnown() &&
                selection().variantSelectable}
            >
              {inert
                ? (
                  <ListPickerFace {...variantFace}>
                    {variantTrigger()}
                  </ListPickerFace>
                )
                : (
                  <ListPicker<string | undefined>
                    label="Choose variant"
                    tooltip={[
                      hints.tooltip("variant.choose"),
                      hints.keys("variant.cycle") &&
                      `${
                        hints.keys("variant.cycle")
                      } cycles choices without opening the picker.`,
                    ].filter(Boolean).join(" ")}
                    optionTooltip={(item) =>
                      `Variant ${item.label} - use this variant for the next prompt.`}
                    triggerLabel={`Variant: ${variantLabel()}`}
                    {...variantFace}
                    applied={applied(selection().variant)}
                    trigger={variantTrigger()}
                    groups={[{
                      key: "variants",
                      items: [
                        {
                          key: "",
                          value: undefined,
                          label: "Default",
                          description: applied(selection().variant)
                            ? selectionLabel(
                              selection().variant.value,
                              "Default",
                            )
                            : undefined,
                        },
                        ...selection().model.variants.map((variant) => ({
                          key: variant,
                          value: variant,
                          label: selectionLabel(variant),
                        })),
                      ],
                    }]}
                    selected={selection().variantChoice ?? ""}
                    control={(control) => {
                      variantPicker = control;
                    }}
                    onPick={owner.chooseVariant}
                    focusAfterPick={ctx.focus}
                  />
                )}
            </Show>
            <Show
              when={(ctx.collapsed() && selection().variantSelectable) ||
                ((ctx.collapsed() || !owner.catalogKnown()) &&
                  selection().variant.value !== undefined)}
            >
              <PromptSetting applied={!!applied(selection().variant)}>
                {variantLabel()}
              </PromptSetting>
            </Show>
          </Show>
        </>
      );
      return {
        selection,
        pending: () => owner.state.pending,
        settings: () => settings(false),
        settingsFace: () => settings(true),
      };
    },
  });
}
