// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionFact } from "@otk/contract";
import type { metadata } from "./metadata.ts";

type NativeRow = ReturnType<typeof metadata>;

/** V2's last report and its generation-local native evidence. */
export class V2SessionCache {
  #rows = new Map<string, { fact: SessionFact; native: NativeRow }>();
  #directories = new Map<string, string>();

  remember(fact: SessionFact, row: NativeRow): void {
    const {
      id,
      title,
      parentID,
      directory,
      projectID,
      timeCreated,
      timeUpdated,
      archived,
      checkoutRoot,
      agent,
      status,
      retry,
      activityAuthority,
      activity,
      attention: { error, errorState },
    } = row;
    this.#rows.set(id, {
      fact,
      native: {
        id,
        title,
        parentID,
        directory,
        projectID,
        timeCreated,
        timeUpdated,
        archived,
        checkoutRoot,
        agent,
        status,
        retry,
        activityAuthority,
        activity: activity &&
          {
            terminal: activity.terminal,
            runID: activity.runID,
            outcome: activity.outcome,
            terminalOrigin: activity.terminalOrigin,
            terminalObservedLive: activity.terminalObservedLive,
            terminalFailure: activity.terminalFailure,
            legacyAcknowledgement: activity.legacyAcknowledgement,
            work: activity.work,
            completion: activity.completion,
            delivered: activity.delivered,
          },
        attention: {
          permissions: 0,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
          error,
          errorState,
        },
      },
    });
    this.observeDirectory(id, directory);
  }

  fact(id: string): SessionFact | undefined {
    return this.#rows.get(id)?.fact;
  }

  row(id: string): NativeRow | undefined {
    return this.#rows.get(id)?.native;
  }

  directory(id: string): string | undefined {
    return this.#directories.get(id);
  }

  observeDirectory(id: string, directory: string): void {
    if (directory) this.#directories.set(id, directory);
  }

  label(id: string): string | undefined {
    return this.fact(id)?.title;
  }

  retry(id: string): SessionFact["retry"] {
    return this.fact(id)?.retry;
  }

  deliveryTarget(id: string): { parentID: string; runID: string } | undefined {
    const fact = this.fact(id);
    const runID = fact?.activity?.terminal?.runID;
    return fact?.parentID && runID
      ? { parentID: fact.parentID, runID }
      : undefined;
  }

  *entries(): IterableIterator<NativeRow> {
    for (const { native } of this.#rows.values()) yield native;
  }

  *children(parentID: string): IterableIterator<string> {
    for (const { fact } of this.#rows.values()) {
      if (fact.parentID === parentID) yield fact.id;
    }
  }

  remove(id: string): void {
    this.#rows.delete(id);
    this.#directories.delete(id);
  }

  clear(): void {
    this.#rows.clear();
    this.#directories.clear();
  }
}
