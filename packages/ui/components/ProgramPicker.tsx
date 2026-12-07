// SPDX-License-Identifier: LGPL-3.0-only
import { createUniqueId, Show } from "solid-js";
import {
  type CommandDefinition,
  createInlineRename,
  failureValue,
} from "@otk/client";
import { OTHER_PROGRAM_ID, type Program } from "@otk/protocol";
import { solidState } from "../state/binding.ts";
import {
  commandHints,
  ownedCommand,
  useCommandPorts,
} from "../keyboard/context.tsx";
import AutoMark from "./AutoMark.tsx";
import MenuItem from "./surface/MenuItem.tsx";
import { PlusIcon } from "./ChromeIcons.tsx";
import ListPicker, { type ListPickerControl } from "./ListPicker.tsx";
import TitleEditor from "./TitleEditor.tsx";
import { OTHER_PROGRAM } from "./SectionLabel.tsx";
import "./ProgramPicker.css" with { type: "text" };

export const MOVE_TO_PROGRAM = "Move to program...";
export const NEW_PROGRAM = "New program";

export default function ProgramPicker(props: {
  label: string;
  programs: readonly Program[];
  selected?: string | null;
  count(id: string): number;
  onPick(id: string | null): void;
  onCreate(name: string): Promise<void>;
  control(control: ListPickerControl): void;
  onClose(): void;
}) {
  const ports = useCommandPorts();
  const hints = commandHints(ports);
  let picker!: ListPickerControl;
  const name = createInlineRename({
    factory: solidState,
    same: () => true,
    rename: async (_target, value) => {
      await props.onCreate(value);
      picker.close();
    },
    failure: (error) =>
      failureValue(error, { actionLabel: "Creating program" }),
  });
  const create: CommandDefinition<void, void> = {
    id: `program.createInPicker@${createUniqueId()}`,
    title: `${NEW_PROGRAM}...`,
    category: "Programs",
    scope: "control",
    run({ published }) {
      name.start({ title: "" }, { input: NEW_PROGRAM, published });
    },
  };
  ownedCommand(ports, create);
  const start = ports.commands.control(create.id, undefined, {
    target: {},
    unshown: "The name field did not open.",
    recovery: "Open the program picker again.",
  });
  return (
    <ListPicker<string | null>
      class="otk-program-picker"
      label={props.label}
      search="Find a program"
      selected={props.selected ?? OTHER_PROGRAM_ID}
      candidateMark
      compact
      groups={[{
        key: "programs",
        items: [
          ...props.programs.map((program) => ({
            key: program.id,
            value: program.id,
            label: program.name,
            search: program.owner,
            qualifier: (
              <AutoMark
                active={program.origin === "auto"}
                label="Grouped by GitHub owner"
              />
            ),
            tag: String(props.count(program.id)),
          })),
          {
            key: OTHER_PROGRAM_ID,
            value: null,
            label: OTHER_PROGRAM,
            tag: String(props.count(OTHER_PROGRAM_ID)),
          },
        ],
      }]}
      control={(control) => {
        picker = control;
        props.control(control);
      }}
      onClose={() => {
        name.cancel();
        props.onClose();
      }}
      onPick={props.onPick}
      footer={
        <div class="otk-program-picker-footer">
          <MenuItem
            kind="action"
            label={create.title}
            action={start}
            title={hints.title(create.id, create.title)}
            icon={PlusIcon}
          />
        </div>
      }
      replaceList={!!name.state.editing}
      replacement={
        <Show when={name.state.editing}>
          <div class="otk-program-picker-editor">
            <TitleEditor
              owner={name}
              label={NEW_PROGRAM}
              placeholder={NEW_PROGRAM}
              maxLength={80}
            />
          </div>
        </Show>
      }
    />
  );
}
