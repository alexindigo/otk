// SPDX-License-Identifier: LGPL-3.0-only

export interface WelcomeEpochWaiters {
  epoch(): number;
  onWelcome(): void;
  notify(revision: number): void;
  wait(
    startedEpoch: number,
    revision: number,
    currentRevision: number,
  ): Promise<boolean>;
  stop(): void;
}

/** Scope revision waiters to one server welcome epoch so restarts never strand pending writes. */
export function createWelcomeEpochWaiters(): WelcomeEpochWaiters {
  let currentEpoch = 0;
  const waiters = new Set<{
    epoch: number;
    revision: number;
    finish(matched: boolean): void;
  }>();
  return {
    epoch: () => currentEpoch,
    onWelcome() {
      currentEpoch++;
      for (const waiter of waiters) waiter.finish(false);
      waiters.clear();
    },
    notify(revision: number) {
      for (const waiter of waiters) {
        if (waiter.epoch !== currentEpoch || revision < waiter.revision) {
          continue;
        }
        waiters.delete(waiter);
        waiter.finish(true);
      }
    },
    wait(
      startedEpoch: number,
      revision: number,
      currentRevision: number,
    ): Promise<boolean> {
      if (startedEpoch !== currentEpoch) return Promise.resolve(false);
      if (currentRevision >= revision) return Promise.resolve(true);
      const settled = Promise.withResolvers<boolean>();
      waiters.add({ epoch: startedEpoch, revision, finish: settled.resolve });
      return settled.promise;
    },
    stop() {
      currentEpoch++;
      for (const waiter of waiters) waiter.finish(false);
      waiters.clear();
    },
  };
}
