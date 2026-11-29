// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness, HarnessSink } from "@otk/harness";
import type { InstancePublication } from "./index/ownership.ts";

/** Core only needs identity; the boot descriptor can also carry native inputs. */
type InstanceIdentity = Readonly<{
  id: string;
  kind: string;
  pluginNamespace?: string;
  upgradeOwner?: string | null;
}>;
type InstanceStatus =
  | "idle"
  | "starting"
  | "started"
  | "failed"
  | "stopping"
  | "stopped";
type StartResource = {
  start(): Promise<void>;
  stop(): Promise<void>;
};
type ResourceStatus = "attempted" | "started";

/** One adapter lifetime, irrespective of native connect/reconnect state. */
export class InstanceRuntime<D extends InstanceIdentity = InstanceIdentity> {
  #generation = 0;
  #publicationsRetired = false;
  #status: InstanceStatus = "idle";
  #resources = new Map<
    string,
    { resource: StartResource; status: ResourceStatus }
  >();
  #stopping?: Promise<void>;

  constructor(readonly descriptor: D, readonly harness: Harness) {}

  get generation(): number {
    return this.#generation;
  }
  get status(): InstanceStatus {
    return this.#status;
  }
  resourceStatus(name: string): ResourceStatus | undefined {
    return this.#resources.get(name)?.status;
  }

  /** A pre-core upgrade worker and its adapter publish for the same lifetime. */
  publication(): InstancePublication {
    const generation = this.#status === "idle"
      ? this.#generation + 1
      : this.#generation;
    return {
      instanceID: this.descriptor.id,
      generation,
      active: () =>
        !this.#publicationsRetired &&
        (this.#status === "idle"
          ? this.#generation + 1 === generation
          : this.#generation === generation &&
            (this.#status === "starting" || this.#status === "started")),
    };
  }

  retirePublications(): void {
    this.#publicationsRetired = true;
  }

  /** Register cleanup before an upgrade can acquire any adapter resource. */
  startBeforeCore(name: string, resource: StartResource): Promise<void> {
    if (this.#status !== "idle" || name === "harness") {
      throw new Error("Cannot prepare an instance resource after core startup");
    }
    return this.#acquire(name, resource);
  }

  async #acquire(name: string, resource: StartResource): Promise<void> {
    if (this.#resources.has(name)) {
      throw new Error(`Instance resource already attempted: ${name}`);
    }
    const record = { resource, status: "attempted" as ResourceStatus };
    this.#resources.set(name, record);
    await resource.start();
    record.status = "started";
  }

  async start(sink: HarnessSink): Promise<void> {
    if (this.#status !== "idle") throw new Error("Instance already used");
    this.#generation++;
    this.#status = "starting";
    try {
      await this.#acquire("harness", {
        start: () => this.harness.core.start(sink),
        stop: () => this.harness.core.stop(),
      });
      if (this.status === "starting") this.#status = "started";
    } catch (error) {
      if (this.status === "starting") this.#status = "failed";
      throw error;
    }
  }

  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    this.retirePublications();
    this.#status = "stopping";
    return this.#stopping = Promise.resolve().then(async () => {
      const errors = new Set<unknown>();
      // The adapter stops first. A pre-core resource may also be used by the
      // adapter; its joined stop must be idempotent so rollback covers either
      // a skipped adapter start or a partial/failed adapter stop.
      for (const { resource } of [...this.#resources.values()].reverse()) {
        try {
          await resource.stop();
        } catch (error) {
          errors.add(error);
        }
      }
      this.#status = "stopped";
      if (errors.size === 1) throw errors.values().next().value;
      if (errors.size) {
        throw new AggregateError(errors, "Instance cleanup failed");
      }
    });
  }
}

/** Singleton rollout: the only registered instance is also the default. */
export class InstanceRegistry<D extends InstanceIdentity = InstanceIdentity> {
  readonly #records = new Map<string, InstanceRuntime<D>>();
  readonly default: InstanceRuntime<D>;

  constructor(descriptor: D, harness: Harness) {
    this.default = new InstanceRuntime(descriptor, harness);
    this.#records.set(descriptor.id, this.default);
  }

  get(id: string): InstanceRuntime<D> | undefined {
    return this.#records.get(id);
  }

  /** Small / standalone compositions have no native startup configuration. */
  static standalone(harness: Harness): InstanceRegistry {
    return new InstanceRegistry(
      {
        id: "standalone",
        kind: harness.core.kind,
        pluginNamespace: harness.core.kind,
      },
      harness,
    );
  }
}
