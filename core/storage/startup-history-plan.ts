// SPDX-License-Identifier: LGPL-3.0-only
import type { StartupHistoryCommand } from "@otk/store";
import { runServingTurn } from "@otk/harness";
import type { ApplicationWrite } from "./durable-commands.ts";

export type StartupHistoryResult = ApplicationWrite["startupHistory"]["result"];
type Result = StartupHistoryResult;

export type StartupHistoryPlan =
  | { readonly type: "commit"; readonly command: StartupHistoryCommand }
  | { readonly type: "unchanged"; readonly value: Result };

/** The acknowledged read view may certify a no-op. Any change sends the
 * complete packet so the transaction can revalidate conflicting ownership. */
export function planStartupHistory(
  command: StartupHistoryCommand,
  owner: (id: string) => string | undefined,
  terminal: (id: string) => number,
): StartupHistoryPlan {
  const result: Result = {
    accepted: [],
    claimed: [],
    conflicts: [],
    terminals: [],
  };
  for (const [index, row] of command.rows.entries()) {
    const witness = row.parentID && row.parentID !== row.id
      ? [row.id, row.parentID]
      : [row.id];
    let conflict = false;
    let unclaimed = false;
    for (const id of witness) {
      const held = owner(id);
      if (held === undefined) unclaimed = true;
      else if (held !== command.instance) {
        result.conflicts.push({ id, owner: held });
        conflict = true;
        break;
      }
    }
    if (conflict) continue;
    if (
      unclaimed || row.terminal !== undefined && row.terminal > terminal(row.id)
    ) {
      return { type: "commit", command };
    }
    result.accepted.push(index);
  }
  return { type: "unchanged", value: result };
}

export type StartupHistoryCommit = {
  value: Result;
  timing: { workerMs: number; commitMs: number };
};

/** A packet may wait for the writer without using the serving budget.
 * Only synchronous batch planning and post-ack publication are charged. */
export async function publishAcknowledgedStartupHistory(
  command: StartupHistoryCommand,
  ports: {
    owner(id: string): string | undefined;
    terminal(id: string): number;
    write(command: StartupHistoryCommand): Promise<StartupHistoryCommit>;
    active(): boolean;
    publish(result: Result): void | Promise<void>;
    observeCommit?(timing: StartupHistoryCommit["timing"]): void;
    finishPlanning?(elapsed: number): void;
    now?(): number;
  },
): Promise<number> {
  const now = ports.now ?? (() => performance.now());
  if (!ports.active()) return 0;
  const plannedAt = now();
  const plan = planStartupHistory(command, ports.owner, ports.terminal);
  let prepared: number;
  let publishedAt: number | undefined;
  let pendingPublication: void | Promise<void>;
  if (plan.type === "commit") {
    const pending = ports.write(plan.command);
    prepared = now() - plannedAt;
    ports.finishPlanning?.(prepared);
    const { value, timing } = await pending;
    const publication = await runServingTurn(
      function publishHistoryAcknowledgement() {
        if (!ports.active()) return;
        const started = now();
        const pending = ports.publish(value);
        ports.observeCommit?.(timing);
        return { started, pending, elapsed: now() - started };
      },
    );
    if (!publication) return prepared;
    if (publication.pending) {
      await publication.pending;
      return prepared + publication.elapsed;
    }
    publishedAt = publication.started;
  } else {
    prepared = now() - plannedAt;
    if (!ports.active()) return prepared;
    publishedAt = now();
    pendingPublication = ports.publish(plan.value);
    if (pendingPublication) {
      const elapsed = now() - publishedAt;
      await pendingPublication;
      return prepared + elapsed;
    }
  }
  if (publishedAt === undefined) return prepared;
  await Promise.resolve();
  return prepared + now() - publishedAt;
}
