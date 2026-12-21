// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, onCleanup } from "solid-js";

export function bindReplyCopy(
  text: () => string | undefined,
  acquire: () => Promise<unknown> | undefined,
) {
  const [failed, setFailed] = createSignal(false);
  const demand = replyCopyDemand({
    ready: () => text() !== undefined,
    acquire,
    failed: setFailed,
  });
  onCleanup(demand.stop);
  return {
    text,
    prepare: demand.prepare,
    unavailable: () =>
      failed()
        ? "Text unavailable. Focus or hover to try again."
        : "Loading text...",
  };
}

/** Demand joins once per mounted reply; the transcript remains the text owner. */
export function replyCopyDemand({ ready, acquire, failed }: {
  ready(): boolean;
  acquire(): Promise<unknown> | undefined;
  failed(value: boolean): void;
}) {
  let pending = false;
  let active = true;
  return {
    prepare() {
      if (!active || pending || ready()) return;
      const work = acquire();
      if (!work) return;
      pending = true;
      failed(false);
      void work.catch(() => {
        if (active) failed(true);
      }).finally(() => pending = false);
    },
    stop() {
      active = false;
    },
  };
}
