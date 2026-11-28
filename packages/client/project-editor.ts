// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ProjectEditSnapshot,
  type ProjectEditTarget,
  type ProjectPatch,
  randomID,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import {
  type FailureValue,
  failureValue,
  operationFailure,
  type OperationReportPort,
} from "./failure-features.ts";
import { RequestFailure } from "./failures.ts";
import type {
  ProjectSettingField as ProjectEditField,
  ProjectSettings,
} from "./project-settings.ts";
export type { ProjectSettingField } from "./project-settings.ts";
import type { ActionControl } from "./commands.ts";

interface DraftField {
  value: string;
  /** Old full-form checkpoints have no confirmed base. */
  baseAtFirstEdit?: string;
  editVersion: number;
  /** Preserve an outside value actually observed while a native save ran. */
  observedDuringSave?: string;
}
type Draft = Partial<Record<ProjectEditField, DraftField>>;
export interface ProjectSettingConflict {
  updated: string;
  supported: boolean;
  /** The intervening outside value if it differs from the current one. */
  observed?: string;
}
export interface ProjectEditorState {
  readonly values: Readonly<Record<ProjectEditField, string>>;
  readonly fields: readonly ProjectEditField[];
  readonly colors: ProjectEditSnapshot["colors"];
  readonly hints: ProjectEditSnapshot["hints"];
  readonly iconSource?: string;
  readonly conflicts: Readonly<
    Partial<Record<ProjectEditField, ProjectSettingConflict>>
  >;
  readonly availability: ProjectSettings["state"]["availability"];
  readonly canSave: boolean;
  readonly dirty: boolean;
  readonly pending: boolean;
  readonly reading: boolean;
  readonly confirming: boolean;
  readonly error: FailureValue;
}
export interface ProjectEditor {
  readonly target: ProjectEditTarget;
  readonly state: ProjectEditorState;
  subscribe(listener: () => void): () => void;
  edit(field: ProjectEditField, value: string): void;
  image(read: () => Promise<string>): Promise<void>;
  resolve(
    field: ProjectEditField,
    choice: "updated" | "keep" | "restore",
  ): void;
  reviewAction(
    field: ProjectEditField,
    choice: "updated" | "keep" | "restore",
  ): ActionControl;
  save(): Promise<void>;
  dismiss(confirm?: () => boolean): boolean;
  keepEditing(): void;
  checkpoint(): unknown;
  restore(checkpoint: unknown): void;
  dispose(): void;
}

const fields = ["name", "icon", "color", "startScript", "autoAccept"] as const;
const entries = (draft: Draft) =>
  fields.flatMap((field) =>
    draft[field] ? [[field, draft[field]] as const] : []
  );

export function createProjectEditor(o: {
  source: ProjectSettings;
  target: ProjectEditTarget;
  update(
    target: ProjectEditTarget,
    patch: ProjectPatch & { autoAccept?: string },
    expected: ProjectPatch & { autoAccept?: string },
  ): Promise<void>;
  factory?: StateFactory;
  sidecarId?: string;
  reportOperation?: OperationReportPort;
}): ProjectEditor {
  const { source, target } = o;
  const key = randomID();
  const draft: Draft = {};
  let alive = true, imageAttempt = 0, editVersion = 0, episode = 0;
  let work: Promise<void> | undefined, imageWork: Promise<void> | undefined;
  let submission: Draft | undefined;
  let confirming = false, error: FailureValue = "";
  let inConflict = false, retract: void | (() => void);
  const revision = (o.factory ?? createState)({ value: 0 });
  const last = () => source.state.snapshot;
  const failureTarget = () => ({
    sidecarId: o.sidecarId,
    directory: target.directory,
    label: last()?.values.name || target.directory,
  });
  const conflicts = (baseline = last()) => {
    const result: Partial<Record<ProjectEditField, ProjectSettingConflict>> =
      {};
    if (!baseline) return result;
    for (const [field, entry] of entries(draft)) {
      const updated = baseline.values[field];
      const supported = baseline.fields.includes(field);
      if (
        !supported || entry.observedDuringSave !== undefined ||
        (entry.baseAtFirstEdit !== updated && entry.value !== updated &&
          submission?.[field]?.value !== updated)
      ) {
        result[field] = {
          updated: updated ?? "",
          supported,
          observed: entry.observedDuringSave === updated
            ? undefined
            : entry.observedDuringSave,
        };
      }
    }
    return result;
  };
  const publish = () => {
    if (!alive) return;
    const next = Object.keys(conflicts()).length !== 0;
    if (next !== inConflict) {
      inConflict = next;
      if (next) {
        const occurrence = `project-settings/${key}/${++episode}`;
        retract = o.reportOperation?.(operationFailure(
          new RequestFailure({
            code: "project.conflict",
            retry: "new-intent",
            diagnosticID: randomID(),
            facts: {
              actionLabel: "Editing project settings",
              target: failureTarget(),
              reason:
                "A project setting changed elsewhere while you were editing.",
              recovery: "Review the marked fields before saving.",
            },
          }),
          { occurrence },
        ));
      } else {
        retract?.();
        retract = undefined;
      }
    }
    revision.update((state) => state.value++);
  };
  const receive = () => {
    const baseline = last();
    if (source.state.availability === "ready" && baseline) {
      for (const [field, entry] of entries(draft)) {
        if (!baseline.fields.includes(field)) continue;
        const updated = baseline.values[field], sent = submission?.[field];
        if (sent) {
          if (updated !== sent.baseAtFirstEdit && updated !== sent.value) {
            entry.observedDuringSave = updated;
          } else if (
            updated === sent.value && entry.editVersion !== sent.editVersion &&
            entry.observedDuringSave === undefined
          ) {
            entry.baseAtFirstEdit = updated;
          }
        } else if (
          updated === entry.value && entry.observedDuringSave === undefined
        ) {
          delete draft[field];
        }
      }
    }
    publish();
  };
  const unsubscribe = source.subscribe(receive);
  const change = (field: ProjectEditField, value: string, base?: string) => {
    const entry = draft[field];
    if (
      value === last()?.values[field] && !submission?.[field] &&
      entry?.observedDuringSave === undefined && last()?.fields.includes(field)
    ) {
      delete draft[field];
    } else {
      draft[field] = {
        value,
        baseAtFirstEdit: entry ? entry.baseAtFirstEdit : base,
        editVersion: ++editVersion,
        observedDuringSave: entry?.observedDuringSave,
      };
    }
    error = "";
    publish();
  };
  const model: ProjectEditor = {
    target,
    get state() {
      void revision.state.value;
      const published = last();
      const conflict = conflicts(published);
      const dirty = Object.keys(draft).length !== 0;
      const values = {} as Record<ProjectEditField, string>;
      for (const field of fields) {
        const value = draft[field]?.value ?? published?.values[field];
        if (value !== undefined || field !== "autoAccept") {
          values[field] = value ?? "";
        }
      }
      return {
        values,
        fields: fields.filter((field) =>
          !!draft[field] || !!published?.fields.includes(field)
        ),
        colors: published?.colors ?? [],
        hints: published?.hints ?? [],
        iconSource: published?.iconSource,
        availability: source.state.availability,
        conflicts: conflict,
        canSave: alive && dirty && !work && !imageWork &&
          source.state.availability === "ready" &&
          Object.keys(conflict).length === 0,
        dirty,
        pending: !!work,
        reading: !!imageWork,
        confirming,
        error,
      };
    },
    subscribe: revision.subscribe,
    edit(field, value) {
      if (!alive || !last()?.fields.includes(field)) return;
      if (field === "icon") {
        imageAttempt++;
        imageWork = undefined;
      }
      change(field, value, last()?.values[field]);
    },
    image(read) {
      if (!alive || !last()?.fields.includes("icon")) return Promise.resolve();
      const attempt = ++imageAttempt;
      const entry = draft.icon;
      const base = entry ? entry.baseAtFirstEdit : last()?.values.icon;
      const pending = Promise.resolve().then(async () => {
        try {
          const data = await read();
          if (alive && attempt === imageAttempt) change("icon", data, base);
        } catch (cause) {
          if (alive && attempt === imageAttempt) {
            error = failureValue(cause, {
              actionLabel: "Reading project icon",
              target: failureTarget(),
              reason: "The image could not be read.",
              recovery: "Choose the image again or use another image.",
            });
            if (error) o.reportOperation?.(operationFailure(error));
          }
        } finally {
          if (imageWork === pending) {
            imageWork = undefined;
            publish();
          }
        }
      });
      imageWork = pending;
      publish();
      return pending;
    },
    resolve(field, choice) {
      if (!alive || work || source.state.availability !== "ready") return;
      const conflict = conflicts()[field], entry = draft[field];
      if (!conflict || !entry) return;
      if (choice === "updated") {
        delete draft[field];
      } else if (conflict.supported) {
        const value = choice === "restore" ? conflict.observed : entry.value;
        if (value === undefined) return;
        if (value === conflict.updated) delete draft[field];
        else {draft[field] = {
            value,
            baseAtFirstEdit: conflict.updated,
            editVersion: ++editVersion,
          };}
      }
      publish();
    },
    reviewAction(field, choice) {
      return {
        availability: () =>
          alive && !work && source.state.availability === "ready"
            ? { available: true }
            : {
              available: false,
              reason: "Wait for current project settings.",
            },
        subscribe: revision.subscribe,
        run: () => {
          model.resolve(field, choice);
          return Promise.resolve({ kind: "shown" });
        },
      };
    },
    save() {
      if (work) return work;
      if (!model.state.canSave) return Promise.resolve();
      const submitted: Draft = structuredClone(draft);
      const patch = Object.fromEntries(
        entries(submitted).map(([field, entry]) => [field, entry.value]),
      );
      const expected = Object.fromEntries(
        entries(submitted).map((
          [field, entry],
        ) => [field, entry.baseAtFirstEdit!]),
      );
      const displayTarget = failureTarget();
      submission = submitted;
      work = Promise.resolve().then(async () => {
        try {
          await o.update(target, patch, expected);
          if (!alive) return;
          await source.refresh();
          if (!alive || source.state.availability !== "ready") return;
          for (const [field, sent] of entries(submitted)) {
            const entry = draft[field], baseline = last();
            if (!entry || !baseline?.fields.includes(field)) continue;
            const confirmed = baseline.values[field];
            if (confirmed !== sent.value) entry.observedDuringSave = confirmed;
            if (entry.observedDuringSave !== undefined) continue;
            if (entry.editVersion === sent.editVersion) delete draft[field];
          }
        } catch (cause) {
          const code = cause instanceof RequestFailure
            ? cause.failure.code
            : undefined;
          if (
            alive &&
            (code === "project.conflict" || code === "project.target" ||
              code === "project.readback")
          ) {
            await source.refresh();
            if (
              alive &&
              (inConflict || source.state.availability === "retargeted")
            ) return;
          }
          const failure = failureValue(cause, {
            actionLabel: "Saving project settings",
            target: displayTarget,
            reason: "Project settings could not be saved.",
            recovery: "Review the latest settings before trying again.",
          });
          if (failure) o.reportOperation?.(operationFailure(failure));
          if (alive) error = failure;
          throw cause;
        } finally {
          submission = undefined;
          work = undefined;
          publish();
        }
      });
      error = "";
      publish();
      return work;
    },
    dismiss(confirm) {
      if (!model.state.dirty && !imageWork) return true;
      if (confirm) return confirm();
      confirming = true;
      publish();
      return false;
    },
    keepEditing() {
      confirming = false;
      publish();
    },
    checkpoint() {
      if (imageWork) {
        throw new Error(
          "Wait for the project image to finish reading before reloading",
        );
      }
      return Object.keys(draft).length
        ? { version: 1, fields: structuredClone(draft) }
        : undefined;
    },
    restore(value) {
      if (!alive || !value || typeof value !== "object") return;
      const checkpoint = value as
        & { version?: unknown; fields?: unknown }
        & Record<string, unknown>;
      const modern = checkpoint.version === 1 && checkpoint.fields &&
          typeof checkpoint.fields === "object"
        ? checkpoint.fields as Record<string, unknown>
        : undefined;
      for (const field of fields) {
        const restored = modern?.[field];
        if (restored && typeof restored === "object") {
          const { value, baseAtFirstEdit, observedDuringSave } =
            restored as DraftField;
          if (typeof value === "string") {
            draft[field] = {
              value,
              baseAtFirstEdit: typeof baseAtFirstEdit === "string"
                ? baseAtFirstEdit
                : undefined,
              editVersion: ++editVersion,
              observedDuringSave: typeof observedDuringSave === "string"
                ? observedDuringSave
                : undefined,
            };
          }
        } else if (
          !modern && typeof checkpoint[field] === "string" &&
          checkpoint[field] !== last()?.values[field]
        ) {
          draft[field] = {
            value: checkpoint[field],
            editVersion: ++editVersion,
          };
        }
      }
      receive();
    },
    dispose() {
      if (!alive) return;
      alive = false;
      unsubscribe();
      source.dispose();
      retract?.();
    },
  };
  return model;
}
