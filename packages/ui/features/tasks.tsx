// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal } from "solid-js";
import { retainForReload } from "../state/reload.tsx";
import type { DialogProps, DialogRegistry } from "../registries/shell.ts";
import Form, { FormInput } from "../components/Form.tsx";
export interface TaskNameInput {
  key?: string;
  name?: string;
  save(name: string): Promise<void>;
}
export function registerTaskDialogs(dialogs: DialogRegistry): void {
  dialogs.register<TaskNameInput>({
    id: "task-name",
    size: "form",
    commandId: "task.name",
    title: (input) => input.name === undefined ? "New task" : "Rename task",
    component: TaskName,
  });
}
function TaskName(props: DialogProps) {
  const input = props.input as TaskNameInput;
  const [name, setName] = createSignal(input.name ?? "");
  props.guard({ dirty: () => name() !== (input.name ?? "") });
  if (input.key) {
    retainForReload(`task-name:${input.key}`, {
      snapshot: name,
      restore(value) {
        setName(String(value));
      },
    });
  }
  return (
    <Form
      title="Task name"
      submitLabel="Save task"
      tooltip="Task name - create the task or save the renamed task."
      pendingLabel={input.name === undefined
        ? "Creating task..."
        : "Renaming task..."}
      onSubmit={async (data) => {
        await input.save(String(data.get("taskName")).trim());
        props.close();
      }}
    >
      <label>
        Name<FormInput
          name="taskName"
          required
          value={name()}
          onInput={(e) => setName(e.currentTarget.value)}
        />
      </label>
    </Form>
  );
}
