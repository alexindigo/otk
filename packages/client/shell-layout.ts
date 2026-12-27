// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  DEFAULT_PREFS,
  type DisclosureLayoutField,
  LAYOUT_SUPERSEDED,
  type LayoutRevision,
  type ServerFrame,
  SHELL_CHROME_FIELDS,
  SHELL_WIDTHS,
  type ShellChromeField,
  type ShellLayout,
  type ShellLayoutCommit,
  type ShellLayoutCommits,
  type ShellLayoutContinuity,
  type ShellLayoutField,
} from "@otk/protocol";
import { RequestFailure } from "./failures.ts";
import {
  advanceIntent,
  type IntentFlight,
  publishIntent,
  stageStoredIntent,
} from "./publish-intent.ts";
import type { ClientIntent, RequestOptions } from "./requests.ts";
import { createState, type StateFactory } from "./state.ts";

type Value = NonNullable<ShellLayout[ShellChromeField]>;
type ContinuityBase = {
  token: string | null;
  value?: Value;
  principal?: string;
};
type DurableChoice = {
  value: Value;
  intent: ClientIntent;
  at: number;
  revision?: LayoutRevision;
  base?: ContinuityBase;
  admission?: NonNullable<RequestOptions["choice"]>["admission"];
};
type Choice = DurableChoice & {
  started?: true;
  done?: PromiseWithResolvers<void>;
};
type Pair = IntentFlight<Choice>;
type Failed = { value: Value; cause: unknown; order: number };

interface ShellLayoutOwner {
  state: { layout: ShellLayout };
  receive(frame: Extract<ServerFrame, { t: "prefs" }>): void;
  patch(value: Partial<ShellLayout>, published?: () => void): Promise<void>;
  disclosure(field: DisclosureLayoutField, collapsed: boolean): Promise<void>;
  disclosureStatus(field: DisclosureLayoutField): {
    pending: boolean;
    error: unknown;
    failureOrder: number;
  };
}

const flatFields = [...SHELL_CHROME_FIELDS, "discoveredCollapsed"] as const;
type FlatField = typeof flatFields[number];

function isLayoutField(value: unknown): value is ShellLayoutField {
  return typeof value === "string" &&
    (flatFields.some((field) => field === value) ||
      value.startsWith("project:[") || value.startsWith("tree:["));
}

function splitField(
  field: ShellLayoutField,
): ["projectCollapsed" | "treeCollapsed", string] | [FlatField] {
  if (field.startsWith("project:")) return ["projectCollapsed", field.slice(8)];
  if (field.startsWith("tree:")) return ["treeCollapsed", field.slice(5)];
  return [field as FlatField];
}

function readField(
  layout: ShellLayout,
  field: ShellLayoutField,
): Value | undefined {
  const [name, key] = splitField(field);
  return key === undefined
    ? layout[name as FlatField]
    : layout[name as "projectCollapsed" | "treeCollapsed"]?.[key];
}

function writeField(
  layout: ShellLayout,
  field: ShellLayoutField,
  value: Value | undefined,
): void {
  const [name, key] = splitField(field);
  if (key === undefined) {
    Object.assign(layout, { [name]: value });
  } else if (name === "projectCollapsed") {
    const changed = { ...layout.projectCollapsed };
    if (value === undefined) delete changed[key];
    else changed[key] = value as boolean;
    layout.projectCollapsed = changed;
  } else {
    const changed = { ...layout.treeCollapsed };
    if (value === true) changed[key] = true;
    else delete changed[key];
    layout.treeCollapsed = changed;
  }
}

function isChromeField(field: ShellLayoutField): field is ShellChromeField {
  return SHELL_CHROME_FIELDS.some((name) => name === field);
}

function matches(
  request: ShellLayoutCommit["request"] | undefined,
  choice: Choice,
): boolean {
  return request?.key === choice.intent.key &&
    request.clientID === choice.intent.clientID;
}

/** Epoch/order is still the CAS; only durable evidence authorizes a new intent. */
function reconcileLayoutChoice(
  choice: Choice,
  actual: LayoutRevision | undefined,
  mark: ShellLayoutCommit | undefined,
  saved: ContinuityBase | undefined,
  witness: ShellLayoutContinuity[ShellChromeField] | undefined,
): "keep" | "advance" | "rebase" | "adopt" {
  if (matches(mark?.request, choice)) return "advance";
  const expected = choice.revision;
  if (!actual || !expected) return "keep";
  if (actual.epoch === expected.epoch) {
    return actual.order > expected.order ? "adopt" : "keep";
  }
  const base = choice.base;
  if (
    !base || !saved || base.principal !== saved.principal ||
    (choice.admission && choice.admission.principal !== saved.principal)
  ) return "adopt";
  // A persisted attribution can predate an unstamped write by an older peer.
  if (matches(witness?.request, choice) && saved.value === choice.value) {
    return "advance";
  }
  return saved.token === base.token && saved.value === base.value
    ? "rebase"
    : "adopt";
}

function restore(value: unknown, field: ShellLayoutField): DurableChoice {
  const item = value as DurableChoice | null;
  if (
    !item || typeof item !== "object" ||
    typeof item.intent?.clientID !== "string" ||
    typeof item.intent.key !== "string" || !Number.isFinite(item.at) ||
    typeof item.value !== (field === "rightView" ? "string" : "boolean") ||
    (item.revision && (typeof item.revision.epoch !== "string" ||
      !Number.isSafeInteger(item.revision.order) || item.revision.order < 0)) ||
    (item.base !== undefined && (!isChromeField(field) || !item.base ||
      (item.base.token !== null && typeof item.base.token !== "string") ||
      (item.base.value === undefined
        ? field !== "rightView"
        : typeof item.base.value !==
          (field === "rightView" ? "string" : "boolean")) ||
      (item.base.principal !== undefined &&
        typeof item.base.principal !== "string"))) ||
    (item.admission && (typeof item.admission.window !== "string" ||
      (item.admission.principal !== undefined &&
        typeof item.admission.principal !== "string")))
  ) {
    throw new TypeError("Invalid saved layout choice");
  }
  const { value: selected, at, revision, base, admission, intent } = item;
  return { value: selected, at, revision, base, admission, intent };
}

export type RememberedChromeLayout = Pick<
  ShellLayout,
  "leftWidth" | "leftCollapsed" | "rightCollapsed" | "rightWidth"
>;

export interface ChromeLayoutStorage {
  key: string;
  area: Storage | null;
}

function validWidth(
  value: unknown,
  bounds: { readonly min: number; readonly max: number },
): value is number {
  return typeof value === "number" && Number.isFinite(value) &&
    value >= bounds.min && value <= bounds.max;
}

/** Parse browser-remembered chrome layout fields; bad or missing fields fall back to default. */
export function parseRememberedChromeLayout(
  raw: string | null,
): Partial<RememberedChromeLayout> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = parseJson(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const value = parsed as Record<string, unknown>;
  const result: Partial<RememberedChromeLayout> = {};
  if (validWidth(value.leftWidth, SHELL_WIDTHS.left)) {
    result.leftWidth = value.leftWidth;
  }
  if (typeof value.leftCollapsed === "boolean") {
    result.leftCollapsed = value.leftCollapsed;
  }
  if (typeof value.rightCollapsed === "boolean") {
    result.rightCollapsed = value.rightCollapsed;
  }
  if (validWidth(value.rightWidth, SHELL_WIDTHS.right)) {
    result.rightWidth = value.rightWidth;
  }
  return result;
}

/** Extract the accepted chrome geometry fields for first-frame reload stability. */
export function pickRememberedChromeLayout(
  layout: ShellLayout,
): Partial<RememberedChromeLayout> {
  const result: Partial<RememberedChromeLayout> = {};
  if (validWidth(layout.leftWidth, SHELL_WIDTHS.left)) {
    result.leftWidth = layout.leftWidth;
  }
  if (typeof layout.leftCollapsed === "boolean") {
    result.leftCollapsed = layout.leftCollapsed;
  }
  if (typeof layout.rightCollapsed === "boolean") {
    result.rightCollapsed = layout.rightCollapsed;
  }
  if (validWidth(layout.rightWidth, SHELL_WIDTHS.right)) {
    result.rightWidth = layout.rightWidth;
  }
  return result;
}

export function readRememberedChromeLayout(
  storage?: ChromeLayoutStorage,
): Partial<RememberedChromeLayout> {
  if (!storage?.area) return {};
  try {
    return parseRememberedChromeLayout(storage.area.getItem(storage.key));
  } catch {
    return {};
  }
}

export function writeRememberedChromeLayout(
  storage: ChromeLayoutStorage | undefined,
  layout: ShellLayout,
): void {
  if (!storage?.area) return;
  try {
    storage.area.setItem(
      storage.key,
      JSON.stringify(pickRememberedChromeLayout(layout)),
    );
  } catch {
    // Remembered geometry is a first-frame hint; storage errors never block layout updates.
  }
}

/** The preference snapshot and the newest local choice publish together. */
export function createShellLayout(o: {
  factory?: StateFactory;
  principal?(): string | undefined;
  intent(): ClientIntent;
  persist(
    patch: Partial<ShellLayout>,
    intent: ClientIntent,
    revision?: LayoutRevision,
    admission?: RequestOptions["choice"],
  ): Promise<unknown>;
  persistDisclosure?(
    field: DisclosureLayoutField,
    collapsed: boolean,
    intent: ClientIntent,
    revision?: LayoutRevision,
    admission?: RequestOptions["choice"],
  ): Promise<unknown>;
  storage?: {
    key: string;
    area: Storage | null;
    chrome?: ChromeLayoutStorage;
    diagnostic(cause: unknown): void;
  };
  checkStorage?: () => Pick<
    import("./requests.ts").RequestTracker,
    "stageStorage"
  >;
  failed?(
    cause: unknown,
    retry: () => Promise<void>,
    field: ShellLayoutField,
  ): void;
}): ShellLayoutOwner {
  let accepted: ShellLayout = {
    ...DEFAULT_PREFS.shellLayout,
    ...readRememberedChromeLayout(o.storage?.chrome),
  };
  let commits: ShellLayoutCommits | undefined;
  let continuity: Partial<ShellLayoutContinuity> = {};
  let booted = false;
  let storage = o.storage?.area;
  const retired = new Set<string>();
  const pending = new Map<ShellLayoutField, Pair>();
  const retained = new Map<
    string,
    { field: ShellLayoutField; pair: Pair; parked?: boolean }
  >();
  const failed = new Map<ShellLayoutField, Failed>();
  let failures = 0;
  const model = (o.factory ?? createState)({
    layout: { ...accepted },
    pending: {} as Partial<Record<ShellLayoutField, true>>,
    failures: {} as Partial<Record<ShellLayoutField, number>>,
  });

  function diagnostic(cause: unknown) {
    storage = undefined;
    try {
      o.storage?.diagnostic(cause);
    } catch { /* Diagnostics never change the choice. */ }
  }

  function remember() {
    if (!storage || !o.storage) return;
    const encode = (
      { value, intent, at, revision, base, admission }: Choice,
    ) => ({
      value,
      intent,
      at,
      revision,
      base,
      admission,
    });
    try {
      for (
        const [key, layout] of [[o.storage.key, true], [
          `${o.storage.key}:disclosure`,
          false,
        ]] as const
      ) {
        const entries = [
          ...[...pending].map(([field, pair]) => ({
            field,
            pair,
            parked: false,
          })),
          ...[...retained.values()].map((entry) => ({
            ...entry,
            parked: entry.parked || pending.has(entry.field),
          })),
        ].filter(({ field }) => isChromeField(field) === layout);
        if (entries.length) {
          storage.setItem(
            key,
            JSON.stringify(
              entries.map((
                { field, pair, parked },
              ) => [
                field,
                encode(pair.flight),
                pair.queued && encode(pair.queued),
                ...(parked ? [true] : []),
              ]),
            ),
          );
        } else storage.removeItem(key);
      }
    } catch (cause) {
      diagnostic(cause);
    }
  }

  function load() {
    if (!o.storage) return;
    let loading = true;
    try {
      if (!storage) throw new Error("Browser storage is unavailable");
      const stored = [o.storage.key, `${o.storage.key}:disclosure`].flatMap((
        key,
      ) => parseJson(storage!.getItem(key) ?? "[]") as unknown[][]);
      for (const [name, flight, queued, parked] of stored) {
        const field = name;
        if (!isLayoutField(field)) {
          throw new TypeError("Invalid saved layout field");
        }
        const pair = {
          flight: restore(flight, field),
          ...(queued == null ? {} : { queued: restore(queued, field) }),
        };
        const key = pair.flight.intent.key;
        retained.set(key, { field, pair, parked: parked === true });
        if (parked === true) continue;
        stageStoredIntent(
          o.checkStorage?.(),
          () => ({
            method: field.startsWith("project:")
              ? "layout.project"
              : field.startsWith("tree:")
              ? "layout.tree"
              : "layout.patch",
          }),
          pair,
          (active, keep) => {
            if (pending.has(field)) {
              retained.set(key, { field, pair, parked: true });
            } else {
              const decision = layoutDecision(field, pair.flight);
              if (decision !== "keep") {
                retained.delete(key);
                if (decision === "advance" && pair.queued) {
                  pending.set(field, {
                    flight: isChromeField(field)
                      ? againstSaved(field, pair.queued)
                      : pair.queued,
                  });
                } else if (decision === "rebase") rebase(field, pair);
              } else if (keep) retained.set(key, { field, pair, parked: true });
              else {
                retained.delete(key);
                if (active) {
                  if (isChromeField(field) && active.flight === pair.queued) {
                    againstSaved(field, active.flight);
                  }
                  pending.set(field, active);
                }
              }
            }
            if (loading) return;
            remember();
            publish();
            pump();
          },
        );
      }
    } catch (cause) {
      pending.clear();
      diagnostic(cause);
    } finally {
      loading = false;
    }
  }

  function publish() {
    const layout = { ...accepted };
    for (const [field, choice] of failed) {
      writeField(layout, field, choice.value);
    }
    for (const [field, pair] of pending) {
      writeField(layout, field, (pair.queued ?? pair.flight).value);
    }
    model.update((state) => {
      model.reconcile(state.layout, layout);
      model.reconcile(
        state.pending,
        Object.fromEntries(
          [...pending.keys()].map((field) => [field, true as const]),
        ),
      );
      model.reconcile(
        state.failures,
        Object.fromEntries(
          [...failed].map(([field, choice]) => [field, choice.order]),
        ),
      );
    });
  }

  function revision(field: ShellLayoutField): LayoutRevision | undefined {
    return commits &&
      { epoch: commits.epoch, order: commits.fields[field]?.order ?? 0 };
  }

  function witness(field: ShellLayoutField) {
    return isChromeField(field) ? continuity[field] : undefined;
  }

  function savedBase(field: ShellLayoutField): ContinuityBase | undefined {
    const current = witness(field);
    if (current === undefined) return;
    return {
      token: current?.token ?? null,
      value: readField(accepted, field),
      principal: o.principal?.(),
    };
  }

  function layoutDecision(field: ShellLayoutField, choice: Choice) {
    return reconcileLayoutChoice(
      choice,
      revision(field),
      commits?.fields[field],
      savedBase(field),
      witness(field),
    );
  }

  function againstSaved(field: ShellLayoutField, choice: Choice): Choice {
    choice.revision = revision(field);
    if (isChromeField(field)) choice.base = savedBase(field);
    return choice;
  }

  function supersede(field: ShellLayoutField, pair: Pair) {
    pending.delete(field);
    pair.flight.done?.resolve();
    pair.queued?.done?.resolve();
  }

  function advance(field: ShellLayoutField, pair: Pair) {
    if (advanceIntent(pending, field, pair, againstSaved)) {
      pair.flight.done?.resolve();
    }
  }

  function rebase(field: ShellLayoutField, pair: Pair) {
    const { value, at, done } = pair.queued ?? pair.flight;
    pending.set(field, {
      flight: againstSaved(field, { value, at, done, intent: o.intent() }),
    });
    if (pair.queued) pair.flight.done?.resolve();
  }

  function pump() {
    if (!booted) return;
    for (const [field, pair] of pending) {
      const choice = pair.flight;
      if (choice.started) continue;
      choice.started = true;
      if (!choice.revision) againstSaved(field, choice);
      remember();
      void Promise.resolve().then(async () => {
        if (pending.get(field) !== pair) return;
        try {
          const admission: RequestOptions["choice"] = {
            admission: choice.admission,
            ...(isChromeField(field) && choice.base && {
              isCurrent: () => pending.get(field) === pair,
            }),
            dispatched(admission) {
              choice.admission = admission;
              remember();
            },
          };
          if (
            field === "discoveredCollapsed" || splitField(field).length === 2
          ) {
            if (!o.persistDisclosure) {
              throw new Error("No persistence for disclosure choices");
            }
            await o.persistDisclosure(
              field as DisclosureLayoutField,
              choice.value as boolean,
              choice.intent,
              choice.revision,
              admission,
            );
          } else {await o.persist(
              { [field]: choice.value },
              choice.intent,
              choice.revision,
              admission,
            );}
          // Compatibility: peers without attributed snapshots settle by result.
          if (!choice.revision && pending.get(field) === pair) {
            writeField(accepted, field, choice.value);
            advance(field, pair);
            remember();
            publish();
            pump();
          }
        } catch (cause) {
          if (pending.get(field) !== pair) return;
          if (
            cause instanceof RequestFailure &&
            cause.failure.code === LAYOUT_SUPERSEDED
          ) {
            // A rejection is only a CAS verdict, not the newer saved value.
            if (choice.base) return;
            supersede(field, pair);
          } else {
            const choice = pair.queued ?? pair.flight;
            pending.delete(field);
            const saved = { value: choice.value, cause, order: ++failures };
            failed.set(field, saved);
            if (o.failed) {
              pair.flight.done?.resolve();
              pair.queued?.done?.resolve();
              o.failed(
                cause,
                () =>
                  failed.get(field) === saved
                    ? choose([[field, saved.value]])
                    : Promise.resolve(),
                field,
              );
            } else {
              pair.flight.done?.reject(cause);
              pair.queued?.done?.reject(cause);
            }
          }
          remember();
          publish();
        }
      });
    }
  }

  function choose(
    values: [ShellLayoutField, Value][],
    published?: () => void,
  ): Promise<void> {
    const choices = values.map(([field, value]) => {
      const done = Promise.withResolvers<void>();
      const choice: Choice & { done: PromiseWithResolvers<void> } = {
        value,
        intent: o.intent(),
        at: Date.now(),
        base: savedBase(field),
        done,
      };
      failed.delete(field);
      return [field, choice] as const;
    });
    publishIntent(pending, choices, {
      admit: (field, choice) => ({ ...choice, revision: revision(field) }),
      supersede: (choice) => choice.done?.resolve(),
      remember,
      publish,
      published,
      pump,
    });
    return Promise.all(choices.map(([, choice]) => choice.done.promise)).then(
      () => {},
    );
  }

  const owner = {
    state: model.state,
    receive(frame: Extract<ServerFrame, { t: "prefs" }>): void {
      const incoming = frame.layoutCommits;
      if (incoming && retired.has(incoming.epoch)) return;
      const sameEpoch = incoming?.epoch === commits?.epoch;
      if (incoming && commits && !sameEpoch) retired.add(commits.epoch);
      const next = { ...frame.prefs.shellLayout };
      const fields = { ...(sameEpoch ? commits?.fields : undefined) };
      const nextContinuity = {
        ...(sameEpoch ? continuity : incoming?.continuity),
      };
      const known = new Set<ShellLayoutField>([
        ...SHELL_CHROME_FIELDS,
        ...Object.keys(commits?.fields ?? {}).filter(isLayoutField),
        ...Object.keys(incoming?.fields ?? {}).filter(isLayoutField),
      ]);
      for (const field of known) {
        const mark = incoming?.fields[field];
        if (
          (!incoming && !commits) || (incoming && !sameEpoch) ||
          (mark && mark.order > (fields[field]?.order ?? 0))
        ) {
          if (mark) fields[field] = mark;
          if (mark && sameEpoch && isChromeField(field)) {
            nextContinuity[field] = incoming?.continuity?.[field];
          }
          if (booted && mark) failed.delete(field);
        } else if (
          Object.hasOwn(fields, field) ||
          isChromeField(field)
        ) {
          writeField(next, field, readField(accepted, field));
        }
      }
      if (incoming) commits = { epoch: incoming.epoch, fields };
      continuity = nextContinuity;
      accepted = next;
      writeRememberedChromeLayout(o.storage?.chrome, accepted);
      if (!booted) {
        booted = true;
        load();
      }
      for (const [field, pair] of pending) {
        switch (layoutDecision(field, pair.flight)) {
          case "advance":
            advance(field, pair);
            break;
          case "adopt":
            supersede(field, pair);
            break;
          case "rebase":
            rebase(field, pair);
            break;
        }
      }
      remember();
      publish();
      pump();
    },
    disclosure(
      field: DisclosureLayoutField,
      collapsed: boolean,
    ): Promise<void> {
      return choose([[field, collapsed]]);
    },
    disclosureStatus(field: DisclosureLayoutField) {
      const failureOrder = model.state.failures[field] ?? 0;
      return {
        pending: !!model.state.pending[field],
        failureOrder,
        error: failureOrder ? failed.get(field)?.cause : undefined,
      };
    },
    patch(value: Partial<ShellLayout>, published?: () => void): Promise<void> {
      const rest = { ...value };
      const choices: [ShellChromeField, Value][] = [];
      for (const field of SHELL_CHROME_FIELDS) {
        const selected = rest[field];
        delete rest[field];
        if (selected === undefined) continue;
        choices.push([field, selected]);
      }
      const settled: Promise<unknown>[] = [choose(choices, published)];
      if (Object.keys(rest).length) {
        settled.push(Promise.resolve().then(() => o.persist(rest, o.intent())));
      }
      return Promise.all(settled).then(() => {});
    },
  };
  return owner;
}
