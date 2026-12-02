// SPDX-License-Identifier: LGPL-3.0-only
import {
  DEFAULT_PREFS,
  type ServerFrame,
  SHELL_CHROME_FIELDS,
  type ShellChromeField,
  type ShellLayout,
  type ShellLayoutCommits,
} from "@otk/protocol";
import type { ClientIntent } from "./requests.ts";
import { createState, type StateFactory } from "./state.ts";

interface Choice {
  intent: ClientIntent;
  patch: Partial<ShellLayout>;
  phase: "pending" | "saved" | "failed";
}

/** The serving prefs snapshot plus at most one local choice per chrome field. */
export function createShellLayout(o: {
  factory?: StateFactory;
  intent(): ClientIntent;
  persist(patch: Partial<ShellLayout>, intent: ClientIntent): Promise<unknown>;
}) {
  let accepted = { ...DEFAULT_PREFS.shellLayout };
  let commits: ShellLayoutCommits | undefined;
  const retired = new Set<string>();
  const choices = new Map<ShellChromeField, Choice>();
  const model = (o.factory ?? createState)({ layout: { ...accepted } });
  let queue = Promise.resolve();

  function publish() {
    const layout = { ...accepted };
    for (const [field, choice] of choices) {
      Object.assign(layout, { [field]: choice.patch[field] });
    }
    model.update((state) => {
      model.reconcile(state.layout, layout);
    });
  }

  return {
    state: model.state,
    receive(frame: Extract<ServerFrame, { t: "prefs" }>): void {
      const incoming = frame.layoutCommits;
      if (incoming && retired.has(incoming.epoch)) return;
      const sameEpoch = incoming?.epoch === commits?.epoch;
      if (incoming && commits && !sameEpoch) retired.add(commits.epoch);
      const next = { ...frame.prefs.shellLayout };
      const fields = { ...(sameEpoch ? commits?.fields : undefined) };
      for (const field of SHELL_CHROME_FIELDS) {
        const choice = choices.get(field);
        const mark = incoming?.fields[field];
        const request = mark?.request;
        const own = !!choice && request?.clientID === choice.intent.clientID;
        // Even a delayed exact echo proves this choice was committed. If a
        // higher-order field value was already accepted, leave that value alone.
        if (own && request?.key === choice.intent.key) choices.delete(field);

        if (!incoming && !commits) {
          // Old peers lack attribution. A successful save can follow their
          // value snapshots, but a rejected choice needs ordered evidence.
          if (
            choice?.phase === "saved" &&
            (next[field] !== accepted[field] ||
              next[field] === choice.patch[field])
          ) choices.delete(field);
        } else if (
          (incoming && !sameEpoch) ||
          (mark && mark.order > (fields[field]?.order ?? 0))
        ) {
          if (mark) {
            fields[field] = mark;
            if (choice && !own && choice.phase !== "pending") {
              choices.delete(field);
            }
          }
        } else {
          // Non-layout broadcasts repeat the latest marks; never treat
          // repeated, missing, or older marks as a new write to this field.
          Object.assign(next, { [field]: accepted[field] });
        }
      }
      if (incoming) commits = { epoch: incoming.epoch, fields };
      accepted = next;
      publish();
    },
    patch(value: Partial<ShellLayout>): Promise<void> {
      const patch = structuredClone(value);
      const choice: Choice = { intent: o.intent(), patch, phase: "pending" };
      // Reserve the persistence slot before publishing, even if a synchronous
      // subscriber issues another intent. Dispatch itself happens afterward.
      const save = queue.then(async () => {
        try {
          await o.persist(patch, choice.intent);
          choice.phase = "saved";
          if (!commits) {
            for (const [field, current] of choices) {
              if (current === choice && accepted[field] === patch[field]) {
                choices.delete(field);
              }
            }
          }
        } catch (error) {
          choice.phase = "failed";
          throw error;
        }
      });
      // Only the ordering chain absorbs errors; callers still get this result.
      queue = save.then(() => {}, () => {});
      const fields = SHELL_CHROME_FIELDS.filter((field) =>
        patch[field] !== undefined
      );
      for (const field of fields) choices.set(field, choice);
      if (fields.length) publish();
      return save;
    },
  };
}
