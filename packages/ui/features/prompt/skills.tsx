// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../../components/tooltip.ts";
import "./skills.css" with { type: "text" };
import { Show } from "solid-js";
import type { SkillOption } from "@otk/protocol";
import ListPicker, {
  type ListPickerControl,
  PickerHeading,
  PickerStatus,
} from "../../components/ListPicker.tsx";
import { ownedCommand } from "../../keyboard/context.tsx";
import type { PromptContext, PromptRegistry } from "../../registries/prompt.ts";
import { bindSkillCatalog } from "./skill-catalog.ts";
import { submitPromptCommand } from "./slash.ts";

const skillPorts = [
  "activeDirectoryCatalog",
  "directoryCatalog",
  "active",
  "props",
  "supports",
  "focus",
  "mount",
  "fail",
  "commands",
  "send",
  "ready",
  "nextSelection",
  "change",
] as const;

export function registerSkillsPrompt(prompt: PromptRegistry): void {
  prompt.register({
    id: "skills",
    ports: skillPorts,
    create(ctx) {
      const picker = createSkillPicker(
        ctx,
        (skill) =>
          submitPromptCommand(ctx, {
            name: skill.name,
            aliases: [],
            source: "skill",
          }, { skill }).then(() => {}),
      );
      return {
        overlay: picker,
      };
    },
  });
}

/** One picker command, one activation command; skill identities never become slash rows. */
export function createSkillPicker(
  ctx: PromptContext<typeof skillPorts[number]>,
  activate: (skill: SkillOption) => Promise<void>,
) {
  const catalog = bindSkillCatalog(ctx);
  let picker: ListPickerControl | undefined, anchor: HTMLDivElement | undefined;
  const enabled = () =>
    ctx.active() && ctx.props.connected && !ctx.props.suspended &&
    ctx.supports("commands");
  ownedCommand(ctx, {
    id: "skill.choose",
    title: "Choose skill",
    category: "Prompt",
    enabled,
    run: () => {
      if (!anchor || !picker) throw new Error("Skill picker is not mounted");
      const rect = anchor.getBoundingClientRect();
      picker.open({
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        origin: anchor,
        focus: () => ctx.focus("draft-edit"),
      });
    },
  });
  ownedCommand(ctx, {
    id: "skill.activate",
    title: "Activate skill",
    category: "Prompt",
    arguments: {
      type: "object",
      properties: {
        name: { type: "string" },
        id: { type: "string", optional: true },
      },
    },
    availability: (_context, skill?: SkillOption) => {
      if (!enabled()) {
        return { available: false, reason: "Session is not connected" };
      }
      const choice = catalog.choices().find((choice) =>
        skill?.id ? choice.id === skill.id : choice.name === skill?.name
      );
      return choice?.unavailable
        ? { available: false, reason: choice.unavailable }
        : choice
        ? { available: true }
        : { available: false, reason: "That skill is no longer available" };
    },
    run: (_context, skill: SkillOption) => activate(skill),
  });
  return () => (
    <div
      class="otk-skill-anchor"
      ref={(element) => {
        anchor = element;
      }}
    >
      <ListPicker<SkillOption>
        label="Skills"
        tooltip="Skills - open the list of skills you can add to the next prompt."
        optionTooltip={(item) =>
          `Skill ${item.label} - add its instructions to the next prompt.`}
        class="otk-skills-picker"
        header={<PickerHeading>Skills</PickerHeading>}
        search="Search skills"
        groups={[{
          key: "skills",
          items: catalog.choices().map((skill) => ({
            key: skill.id ?? skill.name,
            value: skill,
            label: skill.name,
            description: skill.description,
            unavailable: skill.unavailable,
          })),
        }]}
        loading={catalog.loading()}
        error={catalog.unavailable() ? "Skills are unavailable" : undefined}
        status={
          <>
            <Show when={catalog.loading()}>
              <PickerStatus role="status">Loading skills...</PickerStatus>
            </Show>
            <Show when={catalog.unavailable()}>
              <PickerStatus role="status">
                Skills are unavailable
              </PickerStatus>
            </Show>
            <PickerStatus>
              <button
                {...tooltip(
                  "Skill list - fetch a fresh copy of this directory's skills.",
                )}
                type="button"
                onClick={() => void catalog.refresh()?.catch(ctx.fail)}
              >
                Refresh
              </button>
            </PickerStatus>
          </>
        }
        onOpen={() => void catalog.ready().catch(ctx.fail)}
        control={(control) => {
          picker = control;
        }}
        onPick={(skill) =>
          void ctx.commands.run("skill.activate", {
            name: skill.name,
            ...(skill.id ? { id: skill.id } : {}),
          }).catch(ctx.fail)}
        focusAfterPick={() => ctx.focus("pick")}
      />
    </div>
  );
}
