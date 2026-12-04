// SPDX-License-Identifier: LGPL-3.0-only
import { createState, type StateFactory } from "./state.ts";

/** Each feature exports only its unsaved state, never credentials or server caches. */
export interface ReloadOwner {
  snapshot(): unknown;
  restore(value: unknown): void;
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
  load(files: readonly ReloadFile[]): Promise<void>;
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
  readonly ready: Promise<void>;
  readonly state: Readonly<{ pending: boolean }>;
  checkpoint(): void;
  persist(): Promise<void>;
  run(): Promise<void>;
}
export class ReloadRefused extends Error {}
/** A tab-local handoff, not a server receipt or permission to resubmit effects. */
export function createReload(options: {
  key?: string;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  navigate(): void;
  reachable?(): Promise<boolean>;
  owners?: Record<string, ReloadOwner>;
  files?: ReloadFiles;
  factory?: StateFactory;
}): Reload {
  const key = options.key ?? "otk.reload.v1";
  const owners = new Map<string, ReloadOwner>();
  let saved: string | null | undefined;
  let unreadable = false;
  let pending = new Map<string, unknown>();
  let encoded: Encoded | undefined;
  const refs: ReloadFile[] = [];
  try {
    saved = options.storage?.getItem(key);
    if (saved) {
      encoded = JSON.parse(saved);
      pending = new Map(
        decode(encoded!, undefined, refs) as [string, unknown][],
      );
    }
  } catch (cause) {
    unreadable = true;
    console.error("Reload storage diagnostic", cause);
  }
  let hydrating = refs.length > 0 && !!options.files;
  const restore = (key: string, owner: ReloadOwner) => {
    if (pending.has(key)) {
      try {
        owner.restore(pending.get(key));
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
  const ready = options.files?.load(refs).then(() => {
    if (!hydrating) return;
    pending = new Map(decode(encoded!, options.files) as [string, unknown][]);
    hydrating = false;
    for (const [key, owner] of owners) restore(key, owner);
  }, (cause) => {
    hydrating = false;
    unreadable = true;
    console.error("Reload attachment diagnostic", cause);
    for (const [key, owner] of owners) restore(key, owner);
  }) ?? Promise.resolve();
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
    for (const [key, owner] of owners) values.set(key, owner.snapshot());
    const bytes = JSON.stringify(encode([...values], options.files));
    options.storage.setItem(key, bytes);
    if (options.storage.getItem(key) !== bytes) {
      throw new Error("Tab storage did not retain your work");
    }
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
  async function perform() {
    await ready;
    await options.files?.flush();
    checkpoint();
    if (options.reachable && !(await options.reachable())) {
      throw new ReloadRefused("Still unreachable. Page not reloaded.");
    }
    options.navigate();
  }
  function run(): Promise<void> {
    if (work) return work;
    work = Promise.resolve().then(perform).finally(() => {
      work = undefined;
      update((draft) => draft.pending = false);
    });
    update((draft) => draft.pending = true);
    return work;
  }
  return { register, ready, checkpoint, persist, state, run };
}
