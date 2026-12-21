// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  checkpointQuarantine,
  type QuarantinedCheckpoint,
} from "./checkpoint-quarantine.ts";
import { createState, type StateFactory } from "./state.ts";

/** Each feature exports only its unsaved state, never credentials or server caches. */
export interface ReloadOwner {
  snapshot(): unknown;
  restore(value: unknown): void;
  /** Split persisted inputs by their stable owner keys, then rejoin on load. */
  inputs?: {
    split(value: unknown): ReadonlyMap<string, unknown>;
    join(values: ReadonlyMap<string, unknown>): unknown;
  };
}

type InputStorage =
  & Pick<Storage, "getItem" | "setItem">
  & Partial<Pick<Storage, "length" | "key" | "removeItem">>;

export interface InputSaveFailure {
  readonly reason: string;
  retry(): void;
}

/** Checkpoint keyed owners without mounting detached identities on restore. */
export function keyedReload<T extends { id: string }>(options: {
  ids(): readonly string[];
  snapshot(id: string): T;
  restore(value: T): void;
}): ReloadOwner {
  const detached = new Map<string, T>();
  return {
    snapshot() {
      const saved = new Map(detached);
      for (const id of options.ids()) saved.set(id, options.snapshot(id));
      return [...saved.values()];
    },
    restore(value) {
      const ids = new Set(options.ids());
      for (const saved of value as T[]) {
        if (ids.has(saved.id)) {
          options.restore(saved);
          detached.delete(saved.id);
        } else detached.set(saved.id, saved);
      }
    },
  };
}
type Encoded = [string, unknown?];
export type ReloadFile = {
  draft: string;
  attachment: string;
  name: string;
  mime: string;
};
export interface ReloadFiles {
  lookup(part: { name: string; mime: string; dataBase64: string }): ReloadFile;
  load(files: readonly ReloadFile[], complete?: boolean): Promise<void>;
  /** Only reclaim loaded attachments after every referencing owner restores. */
  restored?(references: readonly ReloadFile[]): void;
  saved?(references: readonly ReloadFile[]): void;
  read(file: ReloadFile): string | undefined;
  flush(): Promise<void>;
  retained(): boolean;
}
// Tag every node, not user objects, so own-undefined Default and Sets round-trip
// without colliding with arbitrary user text or plugin field names.
function encode(value: unknown, files?: ReloadFiles): Encoded {
  if (value === undefined) return ["undefined"];
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol") {
      throw new Error("Unsaved state cannot be checkpointed");
    }
    return ["value", value];
  }
  const pack = (value: unknown) => encode(value, files);
  if (value instanceof Set) return ["set", [...value].map(pack)];
  if (Array.isArray(value)) return ["array", value.map(pack)];
  const row = value as Record<string, unknown>;
  const { mime, name, dataBase64, source, kind, url } = row;
  if (
    files && kind === "file" && typeof name === "string" &&
    typeof mime === "string"
  ) {
    if (source === "upload" && typeof dataBase64 === "string") {
      return ["upload", files.lookup({ name, mime, dataBase64 })];
    }
    const prefix = `data:${mime};base64,`;
    if (typeof url === "string" && url.startsWith(prefix)) {
      const { url: _url, ...metadata } = row;
      return ["file-url", [
        pack(metadata),
        files.lookup({
          name,
          mime,
          dataBase64: url.slice(prefix.length),
        }),
      ]];
    }
  }
  return [
    "object",
    Object.entries(value).map(([key, item]) => [key, pack(item)]),
  ];
}
function decode(
  node: Encoded,
  files?: ReloadFiles,
  refs?: ReloadFile[],
): unknown {
  const [kind, value] = node;
  const unpack = (node: Encoded) => decode(node, files, refs);
  if (kind === "undefined") return undefined;
  if (kind === "value") return value;
  if (kind === "upload") {
    const file = value as ReloadFile;
    refs?.push(file);
    return {
      kind: "file",
      source: "upload",
      name: file.name,
      mime: file.mime,
      dataBase64: files?.read(file),
    };
  }
  if (kind === "file-url") {
    const [metadata, file] = value as [Encoded, ReloadFile];
    refs?.push(file);
    const bytes = files?.read(file);
    return {
      ...unpack(metadata) as object,
      ...(bytes === undefined ? {} : {
        url: `data:${file.mime};base64,${bytes}`,
      }),
    };
  }
  if (kind === "array" || kind === "set") {
    const items = (value as Encoded[]).map(unpack);
    return kind === "set" ? new Set(items) : items;
  }
  if (kind !== "object") throw new Error("Invalid reload checkpoint");
  return Object.fromEntries(
    (value as [string, Encoded][]).map(([key, item]) => [key, unpack(item)]),
  );
}
export interface Reload {
  register(key: string, owner: ReloadOwner): () => void;
  observeInput(
    key: string,
    subscribe: (changed: () => void) => () => void,
  ): () => void;
  failure(): InputSaveFailure | undefined;
  quarantined(): QuarantinedCheckpoint | undefined;
  subscribe(listener: () => void): () => void;
  readonly ready: Promise<void>;
  readonly state: Readonly<{ pending: boolean }>;
  checkpoint(): void;
  /** Write an explicitly prepared input snapshot before publishing its transition. */
  writeInput(name: string, value: unknown): void;
  persist(): Promise<void>;
  /** Save the tab's work, then navigate. `spend` runs just before navigating;
   * when it returns false the page stays. */
  run(spend?: () => boolean): Promise<void>;
}
export class ReloadRefused extends Error {}
/** A tab-local handoff, not a server receipt or permission to resubmit effects.
 * Whether the server can be reached is the connection's fact, not Reload's:
 * Reload saves the tab's work and navigates; it never probes again. */
export function createReload(options: {
  key?: string;
  storage: InputStorage | null;
  navigate(): void;
  owners?: Record<string, ReloadOwner>;
  files?: ReloadFiles;
  factory?: StateFactory;
}): Reload {
  const key = options.key ?? "otk.reload.v1";
  const owners = new Map<string, ReloadOwner>();
  const storage = options.storage;
  const prefix = `${key}/input/`;
  const quarantine = checkpointQuarantine(key, storage);
  const committed = new Map<string, string>();
  const durable = new Map<string, Map<string, Encoded>>();
  const dirty = new Set<string>();
  const listeners = new Set<() => void>();
  let failure: InputSaveFailure | undefined;
  let scheduled = false;
  let unreadable = false;
  let pending = new Map<string, unknown>();
  let encoded: Encoded | undefined;
  let filesReady = false;
  const refs: ReloadFile[] = [];
  try {
    // Moving records changes the key index. Enumerate first so a corrupt
    // record never causes a valid neighbor to be skipped.
    const keys: string[] = [];
    for (let i = 0; i < (storage?.length ?? 0); i++) {
      const full = storage?.key?.(i);
      if (full) keys.push(full);
    }
    quarantine.load(keys);
    readRecord(key, (raw, found) => {
      const candidate = parseJson(raw) as Encoded;
      const rows = decode(candidate, undefined, found);
      if (
        !Array.isArray(rows) ||
        !rows.every((row) =>
          Array.isArray(row) && row.length === 2 && typeof row[0] === "string"
        )
      ) throw new Error("Invalid reload owner directory");
      pending = new Map(rows);
      encoded = candidate;
    });
    for (const full of keys) {
      if (!full.startsWith(prefix)) continue;
      readRecord(full, (bytes, found) => {
        const partition: unknown = parseJson(full.slice(prefix.length));
        if (
          !Array.isArray(partition) || partition.length !== 2 ||
          typeof partition[0] !== "string" || typeof partition[1] !== "string"
        ) {
          throw new Error("Invalid reload input key");
        }
        const [name, id] = partition;
        const record = parseJson(bytes) as Encoded;
        decode(record, undefined, found);
        committed.set(full, bytes);
        const inputs = durable.get(name) ?? new Map();
        inputs.set(id, record);
        durable.set(name, inputs);
      });
    }
  } catch (cause) {
    unreadable = true;
    console.error("Reload storage diagnostic", cause);
  }
  function readRecord(
    full: string,
    read: (raw: string, refs: ReloadFile[]) => void,
  ) {
    try {
      const bytes = storage?.getItem(full);
      if (bytes == null) return;
      const found: ReloadFile[] = [];
      try {
        read(bytes, found);
        refs.push(...found);
      } catch {
        quarantine.retain(full, bytes);
      }
    } catch (cause) {
      unreadable = true;
      console.error("Reload storage diagnostic", cause);
    }
  }
  let hydrating = refs.length > 0 && !!options.files;
  const restore = (key: string, owner: ReloadOwner) => {
    const records = durable.get(key);
    if (pending.has(key) || records?.size) {
      try {
        let saved = pending.get(key);
        if (records?.size && owner.inputs) {
          const values = new Map(
            saved === undefined ? [] : owner.inputs.split(saved),
          );
          for (const [id, record] of records) {
            if (record[0] === "undefined") values.delete(id);
            else values.set(id, decode(record, options.files));
          }
          saved = owner.inputs.join(values);
        }
        owner.restore(saved);
        pending.delete(key);
      } catch (cause) {
        unreadable = true;
        console.error("Reload restore diagnostic", key, cause);
      }
    }
  };
  const register = (key: string, owner: ReloadOwner) => {
    if (owners.has(key)) throw new Error("Duplicate reload owner");
    if (!hydrating) restore(key, owner);
    owners.set(key, owner);
    return () => {
      if (owners.get(key) !== owner) return;
      owners.delete(key);
    };
  };
  for (const [key, owner] of Object.entries(options.owners ?? {})) {
    register(key, owner);
  }
  const ready =
    options.files?.load(refs, !unreadable && !quarantine.current()).then(() => {
      if (hydrating) {
        if (encoded) {
          pending = new Map(
            decode(encoded, options.files) as [string, unknown][],
          );
        }
        hydrating = false;
        for (const [key, owner] of owners) restore(key, owner);
      }
      if (!unreadable) {
        filesReady = true;
        options.files?.restored?.(refs);
      }
    }, (cause) => {
      hydrating = false;
      unreadable = true;
      console.error("Reload attachment diagnostic", cause);
      for (const [key, owner] of owners) restore(key, owner);
    }) ?? Promise.resolve();
  const publishFailure = (next?: InputSaveFailure) => {
    if (next?.reason === failure?.reason) return;
    failure = next;
    for (const listener of listeners) listener();
  };
  const write = (name: string, text: string) => {
    if (!storage) throw new Error("Tab storage is unavailable");
    storage.setItem(name, text);
    if (storage.getItem(name) !== text) {
      throw new Error("Tab storage did not retain your work");
    }
  };
  const inputs = (
    name: string,
    owner: ReloadOwner,
    value = owner.snapshot(),
  ) => {
    if (!owner.inputs || !storage?.key) return;
    const records = owner.inputs.split(value);
    const prev = durable.get(name) ?? new Map<string, Encoded>();
    durable.set(name, prev);
    const save = (id: string, record: Encoded) => {
      const full = prefix + JSON.stringify([name, id]);
      const text = JSON.stringify(record);
      if (committed.get(full) === text) return;
      write(full, text);
      committed.set(full, text);
      prev.set(id, record);
    };
    for (const [id, value] of records) save(id, encode(value, options.files));
    for (const id of prev.keys()) if (!records.has(id)) save(id, ["undefined"]);
  };
  const retry = () => flush();
  function retainPersistedFiles() {
    if (!filesReady || !options.files?.saved) return;
    const references: ReloadFile[] = [];
    if (encoded) decode(encoded, undefined, references);
    for (const entries of durable.values()) {
      for (const record of entries.values()) {
        decode(record, undefined, references);
      }
    }
    options.files.saved(references);
  }
  function writeInput(name: string, value: unknown): void {
    const owner = owners.get(name);
    try {
      if (hydrating || unreadable || !storage?.key || !owner?.inputs) {
        throw new ReloadRefused("Input storage is unavailable");
      }
      inputs(name, owner, value);
      retainPersistedFiles();
    } catch (cause) {
      dirty.add(name);
      publishFailure({
        reason: `Could not save ${name}: ${
          cause instanceof Error ? cause.message : "Browser storage failed"
        }`,
        retry,
      });
      throw cause;
    }
  }
  function flush(): void {
    if (hydrating || !dirty.size) return;
    for (const name of dirty) {
      try {
        const owner = owners.get(name);
        if (!owner) {
          dirty.delete(name);
          continue;
        }
        if (unreadable) {
          throw new Error(
            "Saved tab work could not be read and has not been overwritten",
          );
        }
        if (owner.inputs && storage?.key) {
          inputs(name, owner);
          retainPersistedFiles();
        } else checkpoint();
        dirty.delete(name);
      } catch (cause) {
        publishFailure({
          reason: `Could not save ${name}: ${
            cause instanceof Error ? cause.message : "Browser storage failed"
          }`,
          retry,
        });
        return;
      }
    }
    publishFailure();
  }
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      flush();
    });
  };
  void ready.then(schedule);
  const checkpoint = () => {
    if (hydrating) throw new ReloadRefused("Still restoring this tab's work");
    if (unreadable) {
      throw new Error(
        "Saved tab work could not be restored; it has not been overwritten",
      );
    }
    if (!options.storage) {
      throw new Error(
        "Tab storage is unavailable; your work is still in this page",
      );
    }
    const values = new Map(pending);
    for (const [key, owner] of owners) {
      if (owner.inputs && storage?.key) inputs(key, owner);
      else values.set(key, owner.snapshot());
    }
    const next = encode([...values], options.files);
    write(key, JSON.stringify(next));
    encoded = next;
    retainPersistedFiles();
    if (options.files?.retained() === false) {
      throw new ReloadRefused(
        "Draft attachments are still in this page. Page not reloaded.",
      );
    }
  };
  async function persist(): Promise<void> {
    await ready;
    try {
      checkpoint();
    } catch (cause) {
      if (!(cause instanceof ReloadRefused) || !options.files) throw cause;
      await options.files.flush();
      checkpoint();
    }
  }
  const { state, update } = (options.factory ?? createState)({
    pending: false,
  });
  let work: Promise<void> | undefined;
  async function perform(spend?: () => boolean) {
    await ready;
    await options.files?.flush();
    checkpoint();
    if (spend && !spend()) return;
    options.navigate();
  }
  function run(spend?: () => boolean): Promise<void> {
    if (work) return work;
    work = Promise.resolve().then(() => perform(spend)).finally(() => {
      work = undefined;
      update((draft) => draft.pending = false);
    });
    update((draft) => draft.pending = true);
    return work;
  }
  return {
    register,
    observeInput(name, subscribe) {
      return subscribe(() => {
        dirty.add(name);
        schedule();
      });
    },
    failure: () => failure,
    quarantined: quarantine.current,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ready,
    checkpoint,
    writeInput,
    persist,
    state,
    run,
  };
}
