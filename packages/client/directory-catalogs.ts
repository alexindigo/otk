// SPDX-License-Identifier: LGPL-3.0-only
import { OperationFailure, preserveFailure, randomID } from "@otk/protocol";
import type {
  CatalogChunk,
  CatalogChunkKinds,
  CatalogCodec,
  CatalogCodecs,
  CatalogDemandAnswer,
  CatalogDemandIntent,
  CatalogDemandKnown,
  CatalogDemandOutcome,
  CatalogFilesRetainReceipt,
  CatalogHeldKinds,
  CatalogValue,
  DirectoryCatalog,
  DirectoryCatalogKinds,
  PublicFailure,
  ServerFrame,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";
import type { CatalogOwner, CatalogState } from "./catalog-resource.ts";
import { presentFailure } from "./failure-features.ts";
import { RequestFailure } from "./failures.ts";
export interface DirectoryCatalogState {
  catalog?: DirectoryCatalog;
  watchFailure?: PublicFailure;
}
export interface DirectoryCatalogLease {
  readonly state: DirectoryCatalogState;
  subscribe(listener: () => void): () => void;
  ready(kind?: keyof DirectoryCatalogKinds): Promise<void>;
  retainFiles?(): () => void;
  warm(kinds: readonly (keyof DirectoryCatalogKinds)[]): Promise<void>;
  refresh(kind?: keyof DirectoryCatalogKinds): Promise<void>;
  view<K extends keyof DirectoryCatalogKinds>(
    kind: K,
    project?: (value: DirectoryCatalogKinds[K]) => DirectoryCatalogKinds[K],
  ): CatalogOwner<DirectoryCatalogKinds[K]>;
  release(): void;
}
export interface ClientDirectoryCatalogs {
  acquire(
    directory: string,
    options?: { inline?: boolean },
  ): DirectoryCatalogLease;
  receive(frame: ServerFrame): void;
  reconnect?(): void;
  seedFromInitial?(): void;
  hasWatchFailure?(): boolean;
  stop(): void;
}
type Kind = keyof DirectoryCatalogKinds & keyof CatalogChunkKinds;

const MAX_RETAINED_CATALOGS = 64;

/** Retained values are display data, not an authoritative capability list. */
export function isRetainedStaleCatalog(
  catalog: DirectoryCatalog | undefined,
): boolean {
  return !!catalog && catalog.generation === "";
}

/** Last-known choices may paint while a new watch loads, but cannot certify
 * its generation or retain failures, transfers or independently leased files. */
export function staleCatalogValuesForRefresh(
  catalog: DirectoryCatalog | undefined,
): DirectoryCatalog | undefined {
  if (!catalog) return undefined;
  const values: Record<string, CatalogValue<unknown>> = {};
  for (const kind of Object.keys(catalog.values) as Kind[]) {
    const previous = catalog.values[kind];
    if (kind === "files" || !previous) continue;
    values[kind] = {
      state: "digesting",
      revision: 0,
      ...(previous.value === undefined ? {} : { value: previous.value }),
    };
  }
  if (!Object.keys(values).length) return undefined;
  return {
    directory: catalog.directory,
    generation: "",
    revision: 0,
    paths: catalog.paths,
    values: values as DirectoryCatalog["values"],
  };
}

const RETAINABLE_CHOICE_KINDS = [
  "models",
  "agents",
  "commands",
  "skills",
] as const;

/** Keep retained non-file choices while a transient snapshot header omits a
 * supported kind before its chunks or explicit unavailability arrive. */
export function preserveRetainedKindsOnSnapshot(
  previous: DirectoryCatalog | undefined,
  values: DirectoryCatalog["values"],
  supportsChoice?: (kind: keyof DirectoryCatalogKinds) => boolean,
): DirectoryCatalog["values"] {
  if (!isRetainedStaleCatalog(previous)) return values;
  let next: Record<string, CatalogValue<unknown>> | undefined;
  for (const kind of RETAINABLE_CHOICE_KINDS) {
    if (values[kind] !== undefined) continue;
    const retained = previous!.values[kind];
    if (retained?.value === undefined) continue;
    if (!supportsChoice?.(kind)) continue;
    next ??= { ...values };
    next[kind] = {
      state: "digesting",
      revision: 0,
      value: retained.value,
    };
  }
  return (next ?? values) as DirectoryCatalog["values"];
}

/** Whether a live catalog update made models or agents ready with a new value. */
export function hasReadyDisplayCatalogUpdate(
  previous: DirectoryCatalog | undefined,
  next: DirectoryCatalog | undefined,
): boolean {
  if (!next || isRetainedStaleCatalog(next)) return false;
  for (const kind of ["models", "agents"] as const) {
    const current = next.values[kind];
    if (current?.state !== "ready" || current.value === undefined) continue;
    const old = previous?.values[kind];
    if (
      old?.state !== "ready" || old.value !== current.value ||
      old.revision !== current.revision
    ) return true;
  }
  return false;
}

function completeCatalogValue(
  value: CatalogValue<unknown> | undefined,
  revision: number,
): boolean {
  return value?.revision === revision && value.state === "ready" &&
    value.value !== undefined;
}
/** What a demand can say this tab holds: complete values only, never a header
 * or a partly received transfer. Undefined when it holds none of the kinds. */
export function heldCatalogKinds(
  catalog: DirectoryCatalog | undefined,
  kinds: readonly (keyof DirectoryCatalogKinds)[],
): CatalogHeldKinds | undefined {
  const held: CatalogHeldKinds = {};
  let any = false;
  for (const kind of kinds) {
    const value = catalog?.values[kind];
    if (!value || !completeCatalogValue(value, value.revision)) continue;
    held[kind] = {
      generation: catalog!.generation,
      revision: value.revision,
    };
    any = true;
  }
  return any ? held : undefined;
}

/** One generation's order rule, shared by headers and answers: an older
 * revision never replaces a newer one, and a complete value outranks the
 * header of its own revision. */
export function keepsCatalogValue(
  old: CatalogValue<unknown> | undefined,
  next: CatalogValue<unknown> | undefined,
): boolean {
  return !!old && !!next &&
    (old.revision > next.revision ||
      next.value === undefined && next.state !== "unavailable" &&
        completeCatalogValue(old, next.revision));
}

/** A header that leaves a complete value alone proves it current up to that
 * header's catalog revision. */
export function confirmCatalogValue(
  kept: CatalogValue<unknown>,
  revision: number,
): CatalogValue<unknown> {
  return completeCatalogValue(kept, kept.revision) && kept.revision < revision
    ? { ...kept, revision }
    : kept;
}

/** Whether the current watch can be expected to deliver what is demanded. */
export function catalogWatchActive(watch: {
  failed: boolean;
  /** Its receipt is still on the way. */
  pending: boolean;
  /** The generation it last delivered. */
  streamed: string | undefined;
  /** The generation this tab shows. */
  generation: string | undefined;
}): boolean {
  return !watch.failed &&
    (watch.pending ||
      watch.streamed !== undefined && watch.streamed === watch.generation);
}

/** What one outcome makes of a kind. Undefined when it cannot settle it: the
 * outcome is missing, or this tab lacks the value it was told to keep or to
 * have from its stream. */
export function answeredCatalogValue<K extends Kind>(
  outcome: CatalogDemandOutcome<K> | undefined,
  revision: number,
  held: CatalogValue<unknown> | undefined,
  codec: CatalogCodec<K> | undefined,
): CatalogValue<unknown> | undefined {
  if (outcome?.state === "failed") {
    return {
      state: "unavailable",
      revision,
      ...(outcome.failure ? { failure: outcome.failure } : {}),
    };
  }
  if (outcome?.state === "held") {
    return held && completeCatalogValue(held, held.revision)
      ? confirmCatalogValue(held, revision)
      : undefined;
  }
  if (outcome?.state === "ready") {
    return held && completeCatalogValue(held, held.revision) &&
        held.revision >= revision
      ? held
      : undefined;
  }
  if (outcome?.state !== "value" || !codec) return undefined;
  const builder = codec.create();
  builder.append(outcome.items);
  return { state: "ready", revision, value: builder.finish() };
}

/** Whether an answer may speak for this tab. Generations have no order of their
 * own, but the socket does: once the tab's generation has changed since it
 * asked, another generation's answer can't be told from an older one. */
export function catalogAnswerApplies(
  answer: string,
  asked: string | undefined,
  current: string | undefined,
): boolean {
  return answer === current || current === asked;
}

/** Whether an answered kind stands without its watch. A ready value does: the
 * lost watch only stops updates. One that is being read again doesn't, because
 * its replacement would have come on that watch. */
export function answerOutlivesWatch(
  answered: boolean,
  value: CatalogValue<unknown> | undefined,
): boolean {
  return answered && value?.state === "ready";
}

/** The kinds that still wait for a value or a failure in what this tab shows.
 * One its catalog doesn't offer isn't waiting; without a catalog all are. */
export function openCatalogKinds(
  catalog: DirectoryCatalog | undefined,
  kinds: readonly (keyof DirectoryCatalogKinds)[],
): (keyof DirectoryCatalogKinds)[] {
  return kinds.filter((kind) =>
    !catalog || catalog.values[kind]?.state === "digesting"
  );
}

/** Whether asking again can end differently: the server moved on in between. */
export function catalogAnswerAdvanced(
  previous: { generation: string; revision: number } | undefined,
  next: { generation: string; revision: number },
): boolean {
  return !previous || previous.generation !== next.generation ||
    next.revision > previous.revision;
}
interface DemandRecord {
  intent: CatalogDemandIntent;
  work?: Promise<void>;
}
interface CatalogReadFailure {
  failure: PublicFailure;
  operation: "demand" | "refresh";
  intent?: CatalogDemandIntent;
}
interface Resource {
  directory: string;
  refs: number;
  noticeRefs: number;
  alive: boolean;
  version: number;
  current: DirectoryCatalogState;
  state: DirectoryCatalogState;
  notify(): void;
  subscribe(listener: () => void): () => void;
  watch?: {
    result: Promise<DirectoryCatalog | CatalogFilesRetainReceipt>;
    release(): void;
  };
  files?: {
    refs: number;
    operation?: { result: Promise<unknown>; release(): void };
    /** Its watch was refused; Retry starts another. */
    rejected?: boolean;
    controller: AbortController;
  };
  work?: Promise<void>;
  refreshes: Map<string, Promise<void>>;
  controller: AbortController;
  demands: Map<keyof DirectoryCatalogKinds, DemandRecord>;
  readFailures: Map<keyof DirectoryCatalogKinds, CatalogReadFailure>;
  /** The failure identity last announced per kind (or "watch"). */
  noticed: Map<string, string>;
  staging: Map<
    Kind,
    {
      transfer: string;
      revision: number;
      next: number;
      append(items: never[]): void;
      finish(): unknown;
    }
  >;
  retired: Set<string>;
  /** Kinds a demand's answer settled during the current watch. */
  answered: Set<keyof DirectoryCatalogKinds>;
  /** The generation the current watch last delivered; unset until it speaks. */
  streamed?: string;
}
/** Preserve an already-typed catalog RPC failure code; untyped read errors default to transient native.unavailable. */
export function catalogReadFailure(cause: unknown): PublicFailure {
  if (cause instanceof RequestFailure) return cause.failure;
  return preserveFailure(cause, {
    code: cause instanceof OperationFailure ? cause.code : "native.unavailable",
    diagnosticID: randomID(),
    retry: "same-intent",
  });
}

/** Transient catalog outages (D141/D146 Class b) resolve silently without global toasts. */
export function isTransientCatalogFailure(
  failure: PublicFailure | undefined,
): boolean {
  return failure?.code === "native.unavailable";
}

/** One demanded directory resource; volatile values and builders leave with its final borrower. */
/** Decide whether a catalog demand waiter has settled and should stop waiting. */
export function catalogDemandWaitSettled(state: {
  active: boolean;
  alive: boolean;
  hasWatchFailure: boolean;
  hasReadFailure: boolean;
  kindState: CatalogValue<unknown>["state"] | undefined;
}): boolean {
  return !state.active || !state.alive || state.hasWatchFailure ||
    state.hasReadFailure || state.kindState === undefined ||
    state.kindState !== "digesting";
}

/** Decide whether an existing catalog demand reservation can satisfy a new demand call. */
export function shouldReuseCatalogDemand(
  previous: { intent: CatalogDemandIntent; work?: Promise<void> } | undefined,
  intent: CatalogDemandIntent,
  state: CatalogValue<unknown>["state"],
): boolean {
  if (!previous) return false;
  if (state === "ready") return true;
  if (!previous.work && state === "digesting") return false;
  return previous.intent === "consumer" || intent === "warm";
}

/** A kind's failure as the notice sees it: the sidecar's published failure
 * (one identity across its retries) wins over this tab's read attempt. */
export function kindFailure(
  value: CatalogValue<unknown> | undefined,
  read: PublicFailure | undefined,
): PublicFailure | undefined {
  if (value?.state === "unavailable" && value.failure) return value.failure;
  return read;
}

/** Merge active demands and failed demand records across a reconnect/rewatch,
 * promoting `"consumer"` over `"warm"` when both intents exist for a kind. */
export function collectReconnectDemands(
  demands: ReadonlyMap<
    keyof DirectoryCatalogKinds,
    { intent: CatalogDemandIntent }
  >,
  readFailures: ReadonlyMap<
    keyof DirectoryCatalogKinds,
    { operation: "demand" | "refresh"; intent?: CatalogDemandIntent }
  >,
): Array<readonly [keyof DirectoryCatalogKinds, CatalogDemandIntent]> {
  const merged = new Map<keyof DirectoryCatalogKinds, CatalogDemandIntent>();
  const add = (
    kind: keyof DirectoryCatalogKinds,
    intent: CatalogDemandIntent,
  ) => {
    const existing = merged.get(kind);
    if (!existing || intent === "consumer") merged.set(kind, intent);
  };
  for (const [kind, value] of demands) add(kind, value.intent);
  for (const [kind, failure] of readFailures) {
    if (failure.operation !== "demand") continue;
    add(kind, failure.intent ?? "warm");
  }
  return [...merged];
}

export function createDirectoryCatalogs(o: {
  watch(
    directory: string,
  ): {
    result: Promise<DirectoryCatalog | CatalogFilesRetainReceipt>;
    release(): void;
  };
  retainFiles?(
    directory: string,
  ): { result: Promise<unknown>; release(): void };
  demand(
    directory: string,
    kinds: (keyof DirectoryCatalogKinds)[],
    intent: CatalogDemandIntent,
    signal: AbortSignal,
    known: CatalogDemandKnown,
  ): Promise<CatalogDemandAnswer | null | void>;
  refresh(
    directory: string,
    kinds?: (keyof DirectoryCatalogKinds)[],
    signal?: AbortSignal,
  ): Promise<void>;
  codecs: CatalogCodecs;
  supportsChoice?(kind: keyof DirectoryCatalogKinds): boolean;
  initialCatalog?(directory: string): DirectoryCatalog | undefined;
  onCatalogReady?(directory: string, catalog: DirectoryCatalog): void;
  factory?: StateFactory;
  diagnostic?(cause: unknown): void;
  /** The directory's failure for one kind (or its watch) changed: the notice
   * follows this state, never a single read attempt (addendum 2). */
  noticed?(
    directory: string,
    scope: string,
    failure: PublicFailure | undefined,
  ): void;
}): ClientDirectoryCatalogs {
  const resources = new Map<string, Resource>();
  const retainedCatalogs = new Map<string, DirectoryCatalog>();
  let stopped = false;
  const readFailure = catalogReadFailure;
  const refresh = (r: Resource, kinds?: (keyof DirectoryCatalogKinds)[]) => {
    const key = JSON.stringify(kinds ? [...kinds].sort() : null);
    const pending = r.refreshes.get(key);
    if (pending) return pending;
    const signal = r.controller.signal;
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return o.refresh(r.directory, kinds, signal);
    }).finally(
      () => {
        if (r.refreshes.get(key) === work) r.refreshes.delete(key);
      },
    );
    r.refreshes.set(key, work);
    return work;
  };
  const supersede = (r: Resource, generation: string) => {
    r.retired.add(generation);
    r.staging.clear();
    r.answered.clear();
    r.readFailures.clear();
  };
  /** Install a finished demand beside the stream's frames, under their order
   * rules. Returns the kinds it left without a value or a failure. */
  const installAnswer = (
    r: Resource,
    kinds: readonly (keyof DirectoryCatalogKinds)[],
    answer: CatalogDemandAnswer,
    asked: string | undefined,
  ): (keyof DirectoryCatalogKinds)[] => {
    // Announced on the stream, but this tab has at most an older value.
    const lacking = new Set<keyof DirectoryCatalogKinds>();
    const unsettled = () => {
      const open = new Set(openCatalogKinds(r.current.catalog, kinds));
      return kinds.filter((kind) => lacking.has(kind) || open.has(kind));
    };
    const previous = r.current.catalog;
    if (
      answer.directory !== r.directory || r.retired.has(answer.generation) ||
      !catalogAnswerApplies(answer.generation, asked, previous?.generation)
    ) return unsettled();
    const same = previous?.generation === answer.generation
      ? previous
      : undefined;
    if (previous && !same) supersede(r, previous.generation);
    const values: Record<string, CatalogValue<unknown>> = { ...same?.values };
    for (const kind of answer.offered) {
      const last = previous?.values[kind]?.value;
      values[kind] ??= {
        state: "digesting",
        revision: 0,
        ...(last === undefined ? {} : { value: last }),
      };
    }
    for (const kind of kinds as Kind[]) {
      const old = values[kind];
      if (!old) {
        r.demands.delete(kind); // This harness doesn't offer it.
        continue;
      }
      let next: CatalogValue<unknown> | undefined;
      try {
        next = answeredCatalogValue(
          answer.outcomes[kind] as CatalogDemandOutcome<Kind> | undefined,
          answer.revision,
          same ? old : undefined,
          o.codecs[kind] as CatalogCodec<Kind> | undefined,
        );
      } catch (cause) {
        o.diagnostic?.(cause);
      }
      if (
        next && !keepsCatalogValue(old, next) &&
        !completeCatalogValue(old, next.revision)
      ) {
        r.staging.delete(kind);
        r.readFailures.delete(kind);
        values[kind] = next.value === undefined && old.value !== undefined
          ? { ...next, value: old.value }
          : next;
      }
      if (next && values[kind].state === "ready") r.answered.add(kind);
      if (!next && answer.outcomes[kind]?.state === "ready") lacking.add(kind);
    }
    r.current.catalog = {
      directory: answer.directory,
      generation: answer.generation,
      revision: Math.max(same?.revision ?? 0, answer.revision),
      paths: answer.paths,
      values: values as DirectoryCatalog["values"],
    };
    r.notify();
    if (hasReadyDisplayCatalogUpdate(previous, r.current.catalog)) {
      o.onCatalogReady?.(r.directory, r.current.catalog);
    }
    return unsettled();
  };
  /** Ask until each kind has a value or a failure. While the watch is active,
   * the first ask leaves values to the stream; kinds it didn't deliver are asked
   * for again with their value. An answer that a newer header overtook is asked
   * for again too, but only while the server's revision advances. A request that
   * a new generation retired is a first ask again for what is still open. */
  const ask = async (
    r: Resource,
    kinds: readonly (keyof DirectoryCatalogKinds)[],
    intent: CatalogDemandIntent,
    signal: AbortSignal,
    first = true,
    last?: CatalogDemandAnswer,
  ): Promise<void> => {
    const version = r.version, generation = r.current.catalog?.generation;
    const held = heldCatalogKinds(r.current.catalog, kinds);
    const streamed = first && catalogWatchActive({
      failed: r.current.watchFailure !== undefined,
      pending: r.work !== undefined,
      streamed: r.streamed,
      generation,
    });
    let answer: CatalogDemandAnswer | null | void;
    try {
      answer = await o.demand(
        r.directory,
        [...kinds],
        intent,
        signal,
        { ...(held ? { held } : {}), ...(streamed ? { streamed } : {}) },
      );
    } catch (cause) {
      // This failure belongs to the generation the tab has left. Ask the
      // replacement for what its stream hasn't delivered. Another repeat needs
      // another replacement.
      if (
        r.alive && version === r.version && !signal.aborted &&
        generation !== undefined &&
        generation !== r.current.catalog?.generation
      ) {
        const open = openCatalogKinds(r.current.catalog, kinds);
        if (open.length) await ask(r, open, intent, signal);
        return;
      }
      throw cause;
    }
    if (!r.alive || version !== r.version || signal.aborted) return;
    if (!answer) {
      await r.work; // An older server answers only on the stream.
      return;
    }
    const { outcomes } = answer;
    const open = installAnswer(r, kinds, answer, generation);
    if (!open.length) return;
    // A result without its value isn't an attempt to deliver it.
    if (open.every((kind) => outcomes[kind as Kind]?.state === "ready")) {
      if (streamed) return await ask(r, open, intent, signal, false);
    } else if (catalogAnswerAdvanced(last, answer)) {
      return await ask(r, open, intent, signal, false, answer);
    }
    const failure = readFailure(
      new Error("The answer to a catalog demand could not be used"),
    );
    for (const kind of open) {
      r.demands.delete(kind);
      r.readFailures.set(kind, { failure, operation: "demand", intent });
    }
    r.notify();
  };
  const demand = async (
    r: Resource,
    kinds: readonly (keyof DirectoryCatalogKinds)[],
    intent: CatalogDemandIntent,
    active?: () => boolean,
  ): Promise<void> => {
    const version = r.version;
    // The answer names what the harness offers, so a client that knows its
    // choices asks at once. A lost or refused watch receipt can't hold it up.
    await (r.current.catalog || o.supportsChoice ? undefined : r.work);
    if (!r.alive || active && !active()) return;
    if (version !== r.version) return demand(r, kinds, intent, active);
    const files = kinds.length === 1 && kinds[0] === "files"
      ? r.files
      : undefined;
    const fileSignal = files?.controller.signal;
    if (files) {
      try {
        await files.operation?.result;
      } catch (cause) {
        if (!r.alive || active && !active()) return;
        if (version !== r.version) return demand(r, kinds, intent, active);
        if (fileSignal?.aborted || r.readFailures.has("files")) return;
        r.readFailures.set("files", {
          failure: readFailure(cause),
          operation: "demand",
          intent,
        });
        r.notify();
        throw cause;
      }
      if (!r.alive || active && !active()) return;
      if (version !== r.version) return demand(r, kinds, intent, active);
      if (fileSignal?.aborted) return;
    }
    const selected: (keyof DirectoryCatalogKinds)[] = [],
      joined: Promise<void>[] = [];
    const reservations = new Map<keyof DirectoryCatalogKinds, DemandRecord>();
    for (const kind of kinds) {
      const catalog = r.current.catalog;
      const value = catalog?.values[kind];
      // Only harness-advertised kinds can be requested.
      if (
        !value && !((!catalog || isRetainedStaleCatalog(catalog)) &&
          o.supportsChoice?.(kind))
      ) continue;
      if (r.readFailures.has(kind)) continue; // Only explicit Retry re-admits it.
      const previous = r.demands.get(kind);
      // Until this watch or an answer speaks, a kept value is the last watch's.
      const state = value && (!r.work || r.answered.has(kind))
        ? value.state
        : "digesting";
      if (shouldReuseCatalogDemand(previous, intent, state)) {
        // Warm-up can batch kinds, but a finished kind never waits for its peers.
        if (previous!.work && state !== "ready") {
          joined.push(previous!.work);
          reservations.set(kind, previous!);
        }
        continue;
      }
      if (previous && !previous.work && value?.state === "digesting") {
        r.staging.delete(kind as Kind);
      }
      const reservation = { intent };
      r.demands.set(kind, reservation);
      reservations.set(kind, reservation);
      selected.push(kind);
    }
    if (selected.length) {
      const work = ask(r, selected, intent, fileSignal ?? r.controller.signal);
      for (const kind of selected) reservations.get(kind)!.work = work;
      joined.push(work);
      void work.then(() => {}, () => {}).finally(() => {
        for (const kind of selected) {
          const current = r.demands.get(kind);
          if (current?.work === work) current.work = undefined;
        }
      });
    }
    try {
      await Promise.all(joined);
    } catch (cause) {
      if (!r.alive || active && !active()) return;
      if (version !== r.version) return demand(r, kinds, intent, active);
      if (fileSignal?.aborted) return;
      // A failure the kind has already published outranks this rejection.
      for (const [kind, reservation] of reservations) {
        const state = r.current.catalog?.values[kind]?.state;
        if (state === "unavailable" || r.demands.get(kind) !== reservation) {
          continue;
        }
        r.demands.delete(kind);
        if (state !== "ready") {
          r.readFailures.set(kind, {
            failure: readFailure(cause),
            operation: "demand",
            intent: reservation.intent,
          });
        }
      }
      r.notify();
      if (
        kinds.some((kind) =>
          r.current.catalog?.values[kind]?.state === "unavailable"
        )
      ) return;
      throw cause;
    }
    // A renewed watch re-issued these kinds; its answer is the one to join.
    if (
      joined.length && r.alive && version !== r.version &&
      (!active || active())
    ) return demand(r, kinds, intent, active);
  };
  const install = (
    r: Resource,
    catalog: DirectoryCatalog | CatalogFilesRetainReceipt,
  ) => {
    if ("retained" in catalog) return;
    const previous = r.current.catalog;
    const sameGeneration = previous?.generation === catalog.generation;
    if (
      !r.alive || catalog.directory !== r.directory ||
      r.retired.has(catalog.generation)
    ) return;
    r.streamed = catalog.generation;
    if (
      sameGeneration && previous && previous.revision > catalog.revision
    ) return;
    if (previous && previous.generation !== catalog.generation) {
      supersede(r, previous.generation);
    }
    // Metadata-only updates retain the last complete value, never a partial list.
    const values = { ...catalog.values };
    for (const kind of Object.keys(values) as Kind[]) {
      const current = values[kind], old = previous?.values[kind];
      // Both the watch receipt and the socket carry headers. Within a kind's
      // revision a completed transfer outranks its header, wherever it came
      // from. New revisions/generations still publish genuine refresh state.
      if (sameGeneration && old && keepsCatalogValue(old, current)) {
        (values as Record<string, CatalogValue<unknown>>)[kind] =
          confirmCatalogValue(old, catalog.revision);
        continue;
      }
      if (current?.state === "unavailable" || current?.value !== undefined) {
        r.readFailures.delete(kind);
      }
      if (current && current.revision > (old?.revision ?? -1)) {
        r.staging.delete(kind);
      }
      if (current && current.value === undefined) {
        // Native readiness and delivery of a complete value are different
        // boundaries. A header cannot admit a consumer before its chunks, or
        // certify the last-good value as the replacement's complete revision.
        (values as Record<string, CatalogValue<unknown>>)[kind] = {
          ...current,
          state: current.state === "ready" ? "digesting" : current.state,
          ...(old?.value === undefined ? {} : { value: old.value }),
        };
      }
    }
    const mergedValues = preserveRetainedKindsOnSnapshot(
      previous,
      values,
      o.supportsChoice,
    );
    r.current.catalog = { ...catalog, values: mergedValues };
    r.notify();
    if (hasReadyDisplayCatalogUpdate(previous, r.current.catalog)) {
      o.onCatalogReady?.(r.directory, r.current.catalog);
    }
  };
  const stopFiles = (r: Resource) => {
    r.files?.controller.abort();
    r.files?.operation?.release();
  };
  const watchFiles = (r: Resource) => {
    if (!r.files) return;
    stopFiles(r);
    const files = r.files;
    files.controller = new AbortController();
    files.rejected = false;
    const operation = files.operation = o.retainFiles?.(r.directory);
    // Readiness owns the error.
    void operation?.result.catch(() => {
      if (files.operation === operation) files.rejected = true;
    });
  };
  const watch = (r: Resource) => {
    const at = ++r.version;
    r.current.watchFailure = undefined;
    r.controller.abort();
    r.controller = new AbortController();
    const demands = collectReconnectDemands(r.demands, r.readFailures);
    r.demands.clear();
    r.readFailures.clear();
    r.refreshes.clear();
    r.answered.clear();
    r.streamed = undefined;
    r.watch?.release();
    r.staging.clear();
    const operation = o.watch(r.directory);
    r.watch = operation;
    watchFiles(r);
    r.work = operation.result.then((value) => {
      if (r.alive && at === r.version) install(r, value);
    })
      .catch((cause) => {
        if (!r.alive || at !== r.version) return;
        r.current.watchFailure = readFailure(cause);
        r.notify();
        o.diagnostic?.(cause);
      }).finally(() => {
        if (at === r.version) r.work = undefined;
      });
    for (const intent of ["warm", "consumer"] as const) {
      const kinds = demands.filter(([, value]) => value === intent).map((
        [kind],
      ) => kind);
      if (kinds.length) {
        void demand(r, kinds, intent).catch((cause) => {
          if (r.alive && at === r.version) o.diagnostic?.(cause);
        });
      }
    }
  };
  /** Announce each kind's current failure once per identity. */
  const syncNotices = (r: Resource) => {
    if (!o.noticed) return;
    const next = new Map<string, PublicFailure>();
    if (r.alive && r.noticeRefs) {
      if (
        r.current.watchFailure &&
        !isTransientCatalogFailure(r.current.watchFailure)
      ) {
        next.set("watch", r.current.watchFailure);
      }
      const kinds = new Set<keyof DirectoryCatalogKinds>([
        ...Object.keys(r.current.catalog?.values ?? {}) as Kind[],
        ...r.readFailures.keys(),
      ]);
      for (const kind of kinds) {
        const failure = kindFailure(
          r.current.catalog?.values[kind],
          r.readFailures.get(kind)?.failure,
        );
        if (failure && !isTransientCatalogFailure(failure)) {
          next.set(kind, failure);
        }
      }
    }
    for (const [scope, id] of r.noticed) {
      if (next.get(scope)?.diagnosticID === id) continue;
      r.noticed.delete(scope);
      if (!next.has(scope)) o.noticed(r.directory, scope, undefined);
    }
    for (const [scope, failure] of next) {
      if (r.noticed.get(scope) === failure.diagnosticID) continue;
      r.noticed.set(scope, failure.diagnosticID);
      o.noticed(r.directory, scope, failure);
    }
  };
  const retire = (r: Resource) => {
    if (!stopped) {
      const retained = staleCatalogValuesForRefresh(r.current.catalog);
      retainedCatalogs.delete(r.directory);
      if (retained) retainedCatalogs.set(r.directory, retained);
      if (retainedCatalogs.size > MAX_RETAINED_CATALOGS) {
        retainedCatalogs.delete(retainedCatalogs.keys().next().value!);
      }
    }
    r.alive = false;
    r.version++;
    r.controller.abort();
    stopFiles(r);
    r.files = undefined;
    r.watch?.release();
    r.watch = undefined;
    r.staging.clear();
    r.current.catalog = undefined;
    r.current.watchFailure = undefined;
    r.notify();
    resources.delete(r.directory);
  };
  const chunk = <K extends Kind>(
    r: Resource,
    frame: CatalogChunk & { kind: K },
  ) => {
    const catalog = r.current.catalog;
    const current = catalog?.values[frame.kind];
    if (
      !catalog || catalog.generation !== frame.generation ||
      frame.revision < (current?.revision ?? -1) ||
      completeCatalogValue(current, frame.revision)
    ) return;
    const codec = o.codecs[frame.kind] as CatalogCodec<K> | undefined;
    if (!codec) return;
    let builder = r.staging.get(frame.kind);
    if (frame.part === 0) {
      const created = codec.create();
      builder = {
        transfer: frame.transfer,
        revision: frame.revision,
        next: 0,
        append: (items) => created.append(items),
        finish: () => created.finish(),
      };
      r.staging.set(frame.kind, builder);
    }
    if (
      !builder || builder.transfer !== frame.transfer ||
      builder.revision !== frame.revision || builder.next !== frame.part
    ) {
      r.staging.delete(frame.kind);
      void refresh(r, [frame.kind]).catch((cause) => o.diagnostic?.(cause));
      return;
    }
    try {
      builder.append(frame.items as never[]);
      builder.next++;
      if (!frame.last) return;
      const value = builder.finish();
      r.staging.delete(frame.kind);
      r.readFailures.delete(frame.kind);
      r.current.catalog = {
        ...catalog,
        revision: Math.max(catalog.revision, frame.revision),
        values: {
          ...catalog.values,
          [frame.kind]: {
            state: frame.state === "refreshing" ? "digesting" : "ready",
            revision: frame.revision,
            value,
          },
        },
      };
      r.notify();
      if (hasReadyDisplayCatalogUpdate(catalog, r.current.catalog)) {
        o.onCatalogReady?.(r.directory, r.current.catalog);
      }
    } catch (cause) {
      r.staging.delete(frame.kind);
      o.diagnostic?.(cause);
      void refresh(r, [frame.kind]).catch((error) => o.diagnostic?.(error));
    }
  };
  return {
    acquire(directory, options) {
      if (stopped) throw new Error("Directory catalogs are stopped");
      let r = resources.get(directory);
      if (!r) {
        const store = (o.factory ?? createState)({ revision: 0 });
        const current: DirectoryCatalogState = {
          catalog: retainedCatalogs.get(directory) ??
            o.initialCatalog?.(directory),
        };
        retainedCatalogs.delete(directory);
        const state: DirectoryCatalogState = {
          get catalog() {
            void store.state.revision;
            return current.catalog;
          },
          get watchFailure() {
            void store.state.revision;
            return current.watchFailure;
          },
        };
        r = {
          directory,
          refs: 0,
          noticeRefs: 0,
          alive: true,
          version: 0,
          current,
          state,
          staging: new Map(),
          retired: new Set(),
          answered: new Set(),
          controller: new AbortController(),
          demands: new Map(),
          readFailures: new Map(),
          noticed: new Map(),
          refreshes: new Map(),
          notify: () => {
            store.update((s) => {
              s.revision++;
            });
            syncNotices(r!);
          },
          subscribe: (f) => store.subscribe(f),
        };
        resources.set(directory, r);
        watch(r);
      }
      const resource = r;
      resource.refs++;
      if (!options?.inline) {
        resource.noticeRefs++;
        syncNotices(resource);
      }
      let alive = true;
      const releases = new Set<() => void>();
      const fileReleases = new Set<() => void>();
      const subscribe = (f: () => void) => {
        const stop = resource.subscribe(f);
        releases.add(stop);
        return () => {
          stop();
          releases.delete(stop);
        };
      };
      const released = Promise.withResolvers<void>();
      const stopRetired = subscribe(() => {
        if (!resource.alive) {
          released.resolve();
          stopRetired();
        }
      });
      const awaitKind = async (kind?: keyof DirectoryCatalogKinds) => {
        if (!alive || !resource.alive) return;
        const files = kind === "files" ? resource.files : undefined;
        const active = () => alive && (!files || resource.files === files);
        await Promise.race([
          kind ? demand(resource, [kind], "consumer", active) : resource.work,
          released.promise,
        ]);
        const settled = () =>
          catalogDemandWaitSettled({
            active: active(),
            alive: resource.alive,
            hasWatchFailure: resource.current.watchFailure !== undefined,
            hasReadFailure: kind ? resource.readFailures.has(kind) : false,
            kindState: kind
              ? resource.current.catalog?.values[kind]?.state
              : undefined,
          });
        if (!kind || settled()) return;
        await new Promise<void>((resolve) => {
          const stop = subscribe(() => {
            if (settled()) {
              stop();
              resolve();
            }
          });
        });
      };
      const retry = async (kind?: keyof DirectoryCatalogKinds) => {
        if (!alive || !resource.alive) return;
        const failed = kind === undefined
          ? undefined
          : resource.readFailures.get(kind);
        const catalog = resource.current.catalog;
        const unavailable = kind !== undefined &&
          catalog?.values[kind]?.state === "unavailable";
        const silent = resource.streamed === undefined ||
          resource.streamed !== catalog?.generation;
        if (
          resource.current.watchFailure ||
          silent && (failed || unavailable && !resource.work)
        ) {
          // Without a watch, refresh cannot publish a replacement to borrowers.
          watch(resource);
          resource.notify();
        } else if (failed || !resource.work) {
          const at = resource.version;
          if (kind !== undefined) resource.readFailures.delete(kind);
          if (kind === "files" && resource.files?.rejected) {
            watchFiles(resource);
          }
          try {
            if (kind !== undefined && failed?.operation === "demand") {
              await demand(
                resource,
                [kind],
                failed.intent ?? "consumer",
                () => alive,
              );
            } else {
              await refresh(resource, kind === undefined ? undefined : [kind]);
              // The refresh succeeded, but its publication hasn't arrived: ask.
              if (
                kind !== undefined &&
                resource.current.catalog?.values[kind]?.state === "unavailable"
              ) resource.demands.delete(kind);
            }
          } catch (cause) {
            if (kind === undefined) throw cause;
            if (
              alive && resource.alive && at === resource.version &&
              !resource.readFailures.has(kind)
            ) {
              resource.readFailures.set(kind, {
                failure: readFailure(cause),
                operation: failed?.operation ?? "refresh",
                intent: failed?.intent,
              });
              resource.notify();
            }
            return;
          }
        }
        await awaitKind(kind);
      };
      const lease: DirectoryCatalogLease = {
        state: resource.state,
        subscribe,
        ready(kind) {
          // Imperative callers can start a new intent; a view joining the
          // current read must leave its published failure for explicit Retry.
          if (
            alive && resource.alive && kind &&
            resource.readFailures.get(kind)?.operation === "demand"
          ) {
            resource.readFailures.delete(kind);
          }
          return awaitKind(kind);
        },
        retainFiles: () => {
          if (!alive || !resource.alive) return () => {};
          if (!resource.files) {
            resource.files = { refs: 0, controller: new AbortController() };
            watchFiles(resource);
          }
          const files = resource.files;
          files.refs++;
          const release = () => {
            if (
              !fileReleases.delete(release) || --files.refs !== 0 ||
              resource.files !== files
            ) return;
            stopFiles(resource);
            resource.files = undefined;
            resource.demands.delete("files");
            resource.notify();
          };
          fileReleases.add(release);
          return release;
        },
        warm: (kinds) =>
          alive ? demand(resource, kinds, "warm") : Promise.resolve(),
        refresh: (kind) => retry(kind),
        view<K extends keyof DirectoryCatalogKinds>(
          kind: K,
          project?: (
            value: DirectoryCatalogKinds[K],
          ) => DirectoryCatalogKinds[K],
        ): CatalogOwner<DirectoryCatalogKinds[K]> {
          let missing: {
            generation: string | undefined;
            revision: number | undefined;
            failure: PublicFailure;
          } | undefined;
          const state = (): CatalogState<DirectoryCatalogKinds[K]> => {
            const { catalog } = lease.state;
            const current = catalog?.values[kind];
            const watchFailure =
              answerOutlivesWatch(resource.answered.has(kind), current)
                ? undefined
                : lease.state.watchFailure;
            const rejected = resource.readFailures.get(kind)?.failure;
            const supported = current !== undefined ||
              ((!catalog || isRetainedStaleCatalog(catalog)) &&
                o.supportsChoice?.(kind));
            if (!supported) return { tag: "unsupported" };
            if (!current && !watchFailure && !rejected) {
              return { tag: "first-loading" };
            }
            const value = current?.value === undefined
              ? undefined
              : project
              ? project(current.value)
              : current.value;
            if (watchFailure || rejected || current?.state === "unavailable") {
              let failure = watchFailure ?? rejected ?? current?.failure;
              if (!failure) {
                if (
                  !missing || missing.generation !== catalog?.generation ||
                  missing.revision !== current?.revision
                ) {
                  missing = {
                    generation: catalog?.generation,
                    revision: current?.revision,
                    failure: {
                      code: "native.unavailable",
                      diagnosticID: randomID(),
                      retry: "same-intent",
                    },
                  };
                }
                failure = missing.failure;
              }
              return {
                tag: "failed",
                cause: presentFailure({
                  ...failure,
                  facts: {
                    actionLabel: `Loading ${kind}`,
                    target: { directory: resource.directory },
                    ...failure.facts,
                  },
                }),
                ...(value === undefined ? {} : { value }),
              };
            }
            if (value === undefined) return { tag: "first-loading" };
            return {
              tag: current?.state === "ready" ? "ready" : "refreshing",
              value,
            };
          };
          return {
            get state() {
              return state();
            },
            subscribe: (f) => subscribe(() => f(state())),
            connect() {},
            settle: async () => {
              await awaitKind(kind);
              return state();
            },
            refresh: () => retry(kind),
            dispose() {},
          };
        },
        release() {
          if (!alive) return;
          alive = false;
          if (!options?.inline) resource.noticeRefs--;
          for (const release of fileReleases) release();
          released.resolve();
          // Wake kind readiness before releasing this borrower's callbacks.
          resource.notify();
          for (const stop of releases) stop();
          releases.clear();
          if (--resource.refs === 0) retire(resource);
        },
      };
      return lease;
    },
    receive(frame) {
      if (stopped) return;
      if (frame.t === "welcome") {
        for (const r of resources.values()) {
          r.retired.clear();
          r.current.catalog = staleCatalogValuesForRefresh(r.current.catalog);
          watch(r);
          r.notify();
        }
      } else if (frame.t === "catalog.snapshot") {
        const r = resources.get(frame.catalog.directory);
        if (r) install(r, frame.catalog);
      } else if (frame.t === "catalog.chunk") {
        const r = resources.get(frame.directory);
        if (r) chunk(r, frame);
      }
    },
    reconnect() {
      if (stopped) return;
      for (const r of resources.values()) {
        r.retired.clear();
        watch(r);
        r.notify();
      }
    },
    seedFromInitial() {
      if (stopped || !o.initialCatalog) return;
      for (const r of resources.values()) {
        if (r.current.catalog !== undefined) continue;
        const initial = o.initialCatalog(r.directory);
        if (!initial) continue;
        r.current.catalog = initial;
        r.notify();
      }
    },
    hasWatchFailure() {
      for (const r of resources.values()) {
        if (r.current.watchFailure) return true;
      }
      return false;
    },
    stop() {
      stopped = true;
      retainedCatalogs.clear();
      for (const r of resources.values()) retire(r);
    },
  };
}
