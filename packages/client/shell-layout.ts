// SPDX-License-Identifier: LGPL-3.0-only
import {
  DEFAULT_PREFS,
  LAYOUT_SUPERSEDED,
  type LayoutRevision,
  type ServerFrame,
  SHELL_CHROME_FIELDS,
  type ShellChromeField,
  type ShellLayout,
  type ShellLayoutCommit,
  type ShellLayoutCommits,
} from "@otk/protocol";
import { RequestFailure } from "./failures.ts";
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
type Pair = { flight: Choice; queued?: Choice };
type Failed = { value: Value };

interface ShellLayoutOwner {
  state: { layout: ShellLayout };
  receive(frame: Extract<ServerFrame, { t: "prefs" }>): void;
  patch(value: Partial<ShellLayout>): Promise<void>;
}

function matches(mark: ShellLayoutCommit | undefined, choice: Choice): boolean {
  return mark?.request?.key === choice.intent.key &&
    mark.request.clientID === choice.intent.clientID;
}

function restore(value: unknown, field: ShellChromeField): DurableChoice {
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
  storage?: {
    key: string;
    area: Storage | null;
    diagnostic(cause: unknown): void;
  };
  failed?(cause: unknown, retry: () => Promise<void>): void;
}): ShellLayoutOwner {
  let accepted = { ...DEFAULT_PREFS.shellLayout };
  let commits: ShellLayoutCommits | undefined;
  let booted = false;
  let storage = o.storage?.area;
  const retired = new Set<string>();
  const pending = new Map<ShellChromeField, Pair>();
  const failed = new Map<ShellChromeField, Failed>();
  const model = (o.factory ?? createState)({ layout: { ...accepted } });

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
      if (pending.size) {
        storage.setItem(
          o.storage.key,
          JSON.stringify(Array.from(
            pending,
            (
              [field, pair],
            ) => [
              field,
              encode(pair.flight),
              pair.queued && encode(pair.queued),
            ],
          )),
        );
      } else storage.removeItem(o.storage.key);
    } catch (cause) {
      diagnostic(cause);
    }
  }

  function load() {
    if (!o.storage) return;
    try {
      if (!storage) throw new Error("Browser storage is unavailable");
      const raw = storage.getItem(o.storage.key);
      if (!raw) return;
      const stored = JSON.parse(raw) as unknown[][];
      for (const [name, flight, queued] of stored) {
        const field = SHELL_CHROME_FIELDS.find((f) => f === name);
        if (!field) throw new TypeError("Invalid saved layout field");
        pending.set(field, {
          flight: restore(flight, field),
          ...(queued == null ? {} : { queued: restore(queued, field) }),
        });
      }
    } catch (cause) {
      pending.clear();
      diagnostic(cause);
    }
  }

  function publish() {
    const layout = { ...accepted };
    for (const [field, choice] of failed) {
      Object.assign(layout, { [field]: choice.value });
    }
    for (const [field, pair] of pending) {
      Object.assign(layout, { [field]: (pair.queued ?? pair.flight).value });
    }
    model.update((state) => model.reconcile(state.layout, layout));
  }

  function revision(field: ShellChromeField): LayoutRevision | undefined {
    return commits &&
      { epoch: commits.epoch, order: commits.fields[field]?.order ?? 0 };
  }

  function supersede(field: ShellChromeField, pair: Pair) {
    pending.delete(field);
    pair.flight.done?.resolve();
    pair.queued?.done?.resolve();
  }

  function advance(field: ShellChromeField, pair: Pair) {
    pair.flight.done?.resolve();
    if (pair.queued) {
      pair.queued.revision = revision(field);
      pending.set(field, { flight: pair.queued });
    } else pending.delete(field);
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
          await o.persist(
            { [field]: choice.value },
            choice.intent,
            choice.revision,
            {
              admission: choice.admission,
              dispatched(admission) {
                choice.admission = admission;
                remember();
              },
            },
          );
          // Compatibility: peers without attributed snapshots settle by result.
          if (!choice.revision && pending.get(field) === pair) {
            Object.assign(accepted, { [field]: choice.value });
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
            const saved = { value: choice.value };
            failed.set(field, saved);
            if (o.failed) {
              pair.flight.done?.resolve();
              pair.queued?.done?.resolve();
              o.failed(
                cause,
                () =>
                  failed.get(field) === saved
                    ? owner.patch({ [field]: saved.value })
                    : Promise.resolve(),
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

  const owner = {
    state: model.state,
    receive(frame: Extract<ServerFrame, { t: "prefs" }>): void {
      const incoming = frame.layoutCommits;
      if (incoming && retired.has(incoming.epoch)) return;
      const sameEpoch = incoming?.epoch === commits?.epoch;
      if (incoming && commits && !sameEpoch) retired.add(commits.epoch);
      const next = { ...frame.prefs.shellLayout };
      const fields = { ...(sameEpoch ? commits?.fields : undefined) };
      for (const field of SHELL_CHROME_FIELDS) {
        const mark = incoming?.fields[field];
        if (
          (!incoming && !commits) || (incoming && !sameEpoch) ||
          (mark && mark.order > (fields[field]?.order ?? 0))
        ) {
          if (mark) fields[field] = mark;
          if (booted && mark) failed.delete(field);
        } else Object.assign(next, { [field]: accepted[field] });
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
    patch(value: Partial<ShellLayout>): Promise<void> {
      const rest = { ...value };
      const settled: Promise<unknown>[] = [];
      for (const field of SHELL_CHROME_FIELDS) {
        const selected = rest[field];
        delete rest[field];
        if (selected === undefined) continue;
        const done = Promise.withResolvers<void>();
        const choice = {
          value: selected,
          intent: o.intent(),
          at: Date.now(),
          done,
        };
        const pair = pending.get(field);
        failed.delete(field);
        if (pair) {
          pair.queued?.done?.resolve();
          pair.queued = choice;
        } else {pending.set(field, {
            flight: { ...choice, revision: revision(field) },
          });}
        settled.push(done.promise);
      }
      if (settled.length) {
        remember();
        publish();
        pump();
      }
      if (Object.keys(rest).length) {
        settled.push(Promise.resolve().then(() => o.persist(rest, o.intent())));
      }
      return Promise.all(settled).then(() => {});
    },
  };
  return owner;
}
