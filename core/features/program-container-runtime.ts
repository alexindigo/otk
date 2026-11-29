// SPDX-License-Identifier: LGPL-3.0-only
import type { ProgramContainerStatus, ProgramTemplate } from "@otk/protocol";

/** Boot facts are fixed; only the owned container's lifecycle can change live. */
export class ProgramContainerRuntime {
  #status?: ProgramContainerStatus;
  #listeners = new Set<() => void>();

  constructor(
    readonly defaultTemplate: string,
    readonly templates: readonly ProgramTemplate[],
    readonly activeTemplate?: string,
  ) {
    if (activeTemplate) this.#status = "starting";
  }

  get status(): ProgramContainerStatus | undefined {
    return this.#status;
  }

  setStatus(status: ProgramContainerStatus): void {
    if (status === this.#status) return;
    this.#status = status;
    for (const listener of this.#listeners) listener();
  }

  listen(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
