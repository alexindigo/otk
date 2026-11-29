// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DesiredExecution,
  OTHER_CONTAINER_PROGRAM,
  type ProgramContainerStatus,
  type ProgramTemplate,
} from "@otk/protocol";

interface ContainerLifecycle {
  startContainer(): Promise<void>;
  stopContainer(): Promise<void>;
}

/** Boot facts are fixed; only the owned container's lifecycle can change live. */
export class ProgramContainerRuntime {
  lifecycle?: ContainerLifecycle;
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

  /** The legacy Other profile cannot stand in for another scope or template. */
  instanceFor(desired: DesiredExecution): string | undefined {
    if (desired.mode === "host") return "host";
    if (
      desired.scope.kind === "other" && desired.template === this.activeTemplate
    ) {
      return OTHER_CONTAINER_PROGRAM;
    }
  }

  bindLifecycle(lifecycle: ContainerLifecycle): void {
    this.lifecycle = lifecycle;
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
