// SPDX-License-Identifier: LGPL-3.0-only
import { For, Show } from "solid-js";
import { tooltip } from "../../components/tooltip.ts";
import type { PromptRegistry } from "../../registries/prompt.ts";
import { ShieldCheckIcon } from "../../components/ChromeIcons.tsx";
import Menu from "../../components/surface/Menu.tsx";
import { selection } from "../../components/selection.ts";
import SelectionContent from "../../components/SelectionContent.tsx";
import "./approvals.css" with { type: "text" };

const choices = [
  {
    value: "project",
    label: "Use project setting",
    enabled: null,
    help: "Let the requesting session's project decide.",
  },
  {
    value: "auto",
    label: "Auto-accept",
    enabled: true,
    help: "Allow each pending request once.",
  },
  {
    value: "ask",
    label: "Always ask",
    enabled: false,
    help: "Leave pending requests for you to answer.",
  },
] as const;

export function registerAutoApprovePrompt(prompt: PromptRegistry): void {
  prompt.register({
    id: "session-auto-approve",
    create(ctx) {
      const ready = () => !!ctx.approvals?.state.ready;
      const target = () => {
        const family = ctx.approvalTarget?.();
        return family?.sessionID === ctx.sessionID() ? undefined : family;
      };
      const decision = () => ctx.approvals?.decision(ctx.sessionID());
      const on = () => decision()?.enabled === true;
      const selected = () =>
        decision()?.scope !== "session" ? "project" : on() ? "auto" : "ask";
      const scope = () => {
        const value = target();
        return value && value.sessionID !== ctx.sessionID() && value.title
          ? `${value.title} and its helpers`
          : "this session and its helpers";
      };
      return {
        settingsFace: () => (
          <Show when={ready()}>
            <span class="otk-icon-button" />
          </Show>
        ),
        settings: () => (
          <Show when={ready()}>
            <Menu
              label="Session permissions"
              triggerLabel="Auto-approve"
              trigger={<ShieldCheckIcon />}
              triggerClass="otk-auto-approve-toggle otk-icon-button"
              triggerOn={on()}
              tooltip={`Auto-approve is ${
                on() ? "on" : "off"
              }. Choose whether to allow each permission request once for ${scope()}. Native rules apply first.`}
            >
              <For each={choices}>
                {(choice) => (
                  <button
                    type="button"
                    data-otk-selection="vertical"
                    {...tooltip(`${choice.label} - ${choice.help}`)}
                    {...selection({
                      kind: "pressed",
                      selected: selected() === choice.value,
                    })}
                    onClick={() => {
                      void ctx.commands.run("permission.auto", {
                        ...target(),
                        choice: choice.enabled,
                      }).catch(ctx.fail);
                    }}
                  >
                    <SelectionContent>{choice.label}</SelectionContent>
                  </button>
                )}
              </For>
            </Menu>
          </Show>
        ),
      };
    },
  });
}
