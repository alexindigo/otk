// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ProjectEditField,
  ProjectEditSnapshot,
  ProjectEditTarget,
} from "@otk/protocol";
import { createState } from "./state.ts";

export type ProjectSettingField = ProjectEditField | "autoAccept";
export type ProjectSettingsValue =
  & Omit<ProjectEditSnapshot, "values" | "fields">
  & {
    values: ProjectEditSnapshot["values"] & { autoAccept?: "on" | "off" };
    fields: ProjectSettingField[];
  };

/** Complete, demand-only native settings. The catalog supplies a clock, not data. */
export interface ProjectSettingsPublication {
  availability: "ready" | "updating" | "unavailable" | "retargeted";
  snapshot?: ProjectSettingsValue;
  cause?: unknown;
}
export interface ProjectSettings {
  readonly state: ProjectSettingsPublication;
  subscribe(listener: () => void): () => void;
  settled(): Promise<void>;
  refresh(): Promise<void>;
  dispose(): void;
}
export interface ProjectSettingsClock {
  /** Socket and native catalog generation. Neither can borrow retired results. */
  generation: string;
  revision: number;
  policyRevision?: number;
  availability: ProjectSettingsPublication["availability"];
}

export function createProjectSettings(o: {
  target: Pick<ProjectEditTarget, "directory"> & Partial<ProjectEditTarget>;
  clock(): ProjectSettingsClock;
  watch(listener: () => void): () => void;
  read(signal: AbortSignal): Promise<ProjectSettingsValue>;
}): ProjectSettings {
  const store = createState<ProjectSettingsPublication>({
    availability: "updating",
  });
  let projectID = o.target.projectID;
  let alive = true, wanted = 0, processed = 0;
  let clock: ProjectSettingsClock | undefined;
  let current: AbortController | undefined;
  const publish = (
    availability: ProjectSettingsPublication["availability"],
    snapshot = store.state.snapshot,
    cause?: unknown,
  ) => {
    if (
      store.state.availability === availability &&
      store.state.snapshot === snapshot && store.state.cause === cause
    ) return;
    store.update((state) =>
      Object.assign(state, { availability, snapshot, cause })
    );
  };
  const terminal = () => !alive || store.state.availability !== "updating";
  const settled = () => {
    if (terminal()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const stop = store.subscribe(() => {
        if (!terminal()) return;
        stop();
        resolve();
      });
    });
  };
  const pump = () => {
    if (!alive || store.state.availability === "retargeted") return;
    if (clock?.availability !== "ready") {
      publish(clock?.availability ?? "updating");
      return;
    }
    if (wanted === processed || current) return;
    const controller = new AbortController(), attempt = wanted;
    current = controller;
    publish("updating");
    void Promise.resolve().then(async () => {
      const signal = controller.signal;
      const accepts = () => {
        observe(); // A watcher may deliver its callback after promise settlement.
        return alive && !signal.aborted && wanted === attempt;
      };
      try {
        signal.throwIfAborted();
        const next = await o.read(signal);
        if (!accepts()) return;
        if (
          next.directory !== o.target.directory ||
          projectID !== undefined && next.projectID !== projectID
        ) {
          publish("retargeted");
          return;
        }
        projectID ??= next.projectID;
        publish("ready", next);
      } catch (cause) {
        if (accepts()) publish("unavailable", undefined, cause);
      } finally {
        processed = attempt;
        current = undefined;
        pump();
      }
    });
  };
  const observe = () => {
    if (!alive || store.state.availability === "retargeted") return;
    const next = o.clock();
    if (
      clock && next.generation === clock.generation &&
      next.revision < clock.revision
    ) return;
    if (
      next.generation === clock?.generation &&
      next.revision === clock.revision &&
      next.policyRevision === clock.policyRevision &&
      next.availability === clock.availability
    ) return;
    if (
      next.generation !== clock?.generation ||
      next.availability === "unavailable" || next.availability === "retargeted"
    ) {
      current?.abort();
    }
    clock = next;
    wanted++;
    if (next.availability === "ready" && current) publish("updating");
    pump();
  };
  const unwatch = o.watch(observe);
  observe();
  return {
    state: store.state,
    subscribe: store.subscribe,
    settled,
    refresh() {
      observe();
      wanted++;
      if (current && clock?.availability === "ready") publish("updating");
      pump();
      return settled();
    },
    dispose() {
      if (!alive) return;
      alive = false;
      unwatch();
      current?.abort();
      publish("unavailable");
    },
  };
}
