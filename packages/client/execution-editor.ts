// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExecutionSet,
  ExecutionSetting,
  ExecutionState,
  ProgramTemplate,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import type { ProgramsReplica } from "./programs.ts";

const equal = (a?: ExecutionSetting, b?: ExecutionSetting) =>
  a?.mode === b?.mode &&
  (a?.mode !== "container" ||
    b?.mode === "container" && a.template === b.template);

export interface ExecutionEditor {
  readonly projectID: string;
  readonly name: string;
  readonly programs: ProgramsReplica;
  readonly templates: readonly ProgramTemplate[];
  readonly showStatus: boolean;
  readonly project: ExecutionState | undefined;
  readonly inherited: ExecutionState | undefined;
  readonly setting: ExecutionSetting | undefined;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly retargeted: boolean;
  readonly editable: boolean;
  readonly canSave: boolean;
  edit(value: ExecutionSetting): void;
  save(published?: () => void): Promise<void>;
  checkpoint(): ExecutionSetting | undefined;
  restore(checkpoint: unknown): void;
}

/** The draft follows exactly one canonical project; the publication owns its baseline. */
export function createExecutionEditor(o: {
  projectID: string;
  name: string;
  programs: ProgramsReplica;
  liveID(): string | undefined;
  connected(): boolean;
  showStatus(): boolean;
  save(value: ExecutionSet): Promise<void>;
  factory?: StateFactory;
}): ExecutionEditor {
  const draft = (o.factory ?? createState)<
    { choice?: ExecutionSetting; saving: boolean }
  >({ saving: false });
  const project = () => o.programs.effective(o.projectID);
  const setting = () => draft.state.choice ?? project()?.setting;
  const retargeted = () => !!o.liveID() && o.liveID() !== o.projectID;
  const editable = () =>
    o.connected() && o.liveID() === o.projectID && !!project() &&
    !draft.state.saving;
  const dirty = () => !equal(setting(), project()?.setting);
  return {
    projectID: o.projectID,
    name: o.name,
    programs: o.programs,
    get templates() {
      return o.programs.containerSettings?.templates ?? [];
    },
    get showStatus() {
      return o.showStatus();
    },
    get project() {
      return project();
    },
    get inherited() {
      const parent = project()?.parentScope;
      return parent && o.programs.execution(parent);
    },
    get setting() {
      return setting();
    },
    get dirty() {
      return dirty();
    },
    get saving() {
      return draft.state.saving;
    },
    get retargeted() {
      return retargeted();
    },
    get editable() {
      return editable();
    },
    get canSave() {
      return editable() && dirty();
    },
    edit(choice) {
      if (editable()) {
        draft.update((state) => {
          state.choice = choice;
        });
      }
    },
    async save(published) {
      const choice = setting();
      if (!choice || !editable() || !dirty()) return;
      draft.update((state) => {
        state.saving = true;
      });
      try {
        await o.save({
          ...choice,
          scope: { kind: "project", id: o.projectID },
        });
        draft.update((state) => {
          delete state.choice;
        });
      } finally {
        draft.update((state) => {
          state.saving = false;
        });
      }
      // The save port waits for the committed revision; later edits are separate.
      published?.();
    },
    checkpoint: () => draft.state.choice,
    restore(value) {
      if (!value || typeof value !== "object" || !("mode" in value)) return;
      if (value.mode === "host" || value.mode === "inherit") {
        draft.update((state) => {
          state.choice = { mode: value.mode as "host" | "inherit" };
        });
      } else if (
        value.mode === "container" && "template" in value &&
        typeof value.template === "string"
      ) {
        const template = value.template;
        draft.update((state) => {
          state.choice = { mode: "container", template };
        });
      }
    },
  };
}
