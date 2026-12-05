// SPDX-License-Identifier: LGPL-3.0-only
import {
  DEFAULT_PREFS,
  type DisclosureLayoutField,
  LAYOUT_SUPERSEDED,
  type LayoutRevision,
  type ServerFrame,
  SHELL_CHROME_FIELDS,
  type ShellChromeField,
  type ShellLayout,
  type ShellLayoutCommit,
  type ShellLayoutCommits,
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
type DurableChoice = {
  value: Value;
  intent: ClientIntent;
  at: number;
  revision?: LayoutRevision;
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

function matches(mark: ShellLayoutCommit | undefined, choice: Choice): boolean {
  return mark?.request?.key === choice.intent.key &&
    mark.request.clientID === choice.intent.clientID;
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
    (item.admission && (typeof item.admission.window !== "string" ||
      (item.admission.principal !== undefined &&
        typeof item.admission.principal !== "string")))
  ) {
    throw new TypeError("Invalid saved layout choice");
  }
  const { value: selected, at, revision, admission, intent } = item;
  return { value: selected, at, revision, admission, intent };
}

/** The preference snapshot and the newest local choice publish together. */
export function createShellLayout(o: {
  factory?: StateFactory;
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
  let accepted = { ...DEFAULT_PREFS.shellLayout };
  let commits: ShellLayoutCommits | undefined;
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
    const encode = ({ value, intent, at, revision, admission }: Choice) => ({
      value,
      intent,
      at,
      revision,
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
        ].filter(({ field }) =>
          SHELL_CHROME_FIELDS.some((name) => name === field) === layout
        );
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
    try {
      if (!storage) throw new Error("Browser storage is unavailable");
      const stored = [o.storage.key, `${o.storage.key}:disclosure`].flatMap((
        key,
      ) => JSON.parse(storage!.getItem(key) ?? "[]") as unknown[][]);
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
            const mark = commits?.fields[field];
            const actual = revision(field);
            const expected = pair.flight.revision;
            if (pending.has(field)) {
              retained.set(key, { field, pair, parked: true });
            } else if (matches(mark, pair.flight)) {
              retained.delete(key);
              if (pair.queued) {
                pending.set(field, { flight: pair.queued });
              }
            } else if (
              actual && expected &&
              (actual.epoch !== expected.epoch || actual.order > expected.order)
            ) {
              retained.delete(key);
            } else if (keep) retained.set(key, { field, pair, parked: true });
            else {
              retained.delete(key);
              if (active) pending.set(field, active);
            }
            remember();
            publish();
            pump();
          },
        );
      }
    } catch (cause) {
      pending.clear();
      diagnostic(cause);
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

  function supersede(field: ShellLayoutField, pair: Pair) {
    pending.delete(field);
    pair.flight.done?.resolve();
    pair.queued?.done?.resolve();
  }

  function advance(field: ShellLayoutField, pair: Pair) {
    pair.flight.done?.resolve();
    advanceIntent(pending, field, pair, (key, choice) => {
      choice.revision = revision(key);
      return choice;
    });
  }

  function pump() {
    if (!booted) return;
    for (const [field, pair] of pending) {
      const choice = pair.flight;
      if (choice.started) continue;
      choice.started = true;
      choice.revision ??= revision(field);
      remember();
      void Promise.resolve().then(async () => {
        if (pending.get(field) !== pair) return;
        try {
          const admission: RequestOptions["choice"] = {
            admission: choice.admission,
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
          if (booted && mark) failed.delete(field);
        } else if (
          Object.hasOwn(fields, field) ||
          SHELL_CHROME_FIELDS.some((name) => name === field)
        ) {
          writeField(next, field, readField(accepted, field));
        }
      }
      if (incoming) commits = { epoch: incoming.epoch, fields };
      accepted = next;
      if (!booted) {
        booted = true;
        load();
      }
      for (const [field, pair] of pending) {
        const mark = commits?.fields[field];
        const actual = revision(field);
        const expected = pair.flight.revision;
        if (matches(mark, pair.flight)) advance(field, pair);
        else if (
          actual && expected &&
          (actual.epoch !== expected.epoch || actual.order > expected.order)
        ) {
          supersede(field, pair);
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
