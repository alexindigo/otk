// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness, HarnessSink } from "@otk/harness";
import type { DockerConfig } from "./config.ts";
import { OPENCODE_VERSION } from "./templates.ts";
import { DockerInstance, dockerPaths, type InstancePorts } from "./instance.ts";

export function createDockerHarness(
  options: InstancePorts & {
    config: DockerConfig;
    statePath: string;
    makeInner(
      paths: { serviceFile: string; db: string; statePath: string },
    ): Harness;
  },
): Harness {
  const { config, statePath, makeInner } = options;
  const instance = new DockerInstance(config, options);
  const { serviceFile, db } = dockerPaths(config);
  // Capabilities and storage are needed by application composition before
  // start. The stock adapter's constructor performs no discovery or I/O.
  const inner = makeInner({ serviceFile, db, statePath });
  let startup: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let boot: AbortController | undefined;
  let innerAttempted = false;
  const release = async () => {
    try {
      if (innerAttempted) {
        innerAttempted = false;
        await inner.core.stop();
      }
    } finally {
      await instance.stop();
    }
  };
  const start = async (sink: HarnessSink): Promise<void> => {
    if (startup || stopping) {
      throw new Error("Docker harness has already started or stopped");
    }
    boot = new AbortController();
    const signal = boot.signal;
    startup = (async () => {
      try {
        await instance.start(signal);
        signal.throwIfAborted();
        innerAttempted = true;
        await inner.core.start(sink);
        signal.throwIfAborted();
        instance.watch();
      } catch (error) {
        try {
          await release();
        } catch (cleanup) {
          throw new AggregateError(
            [error, cleanup],
            "Docker harness startup and cleanup failed",
          );
        }
        throw error;
      }
    })();
    await startup;
  };
  const stop = () =>
    stopping ??= (async () => {
      boot?.abort();
      await startup?.catch(() => {});
      await release();
    })();
  return {
    storage: inner.storage?.bind(inner),
    capabilities: inner.capabilities,
    core: {
      ...inner.core,
      kind: "opencode-in-docker",
      // Before the first connection, the stock adapter has no observed
      // version yet; our successful launch required the pinned version.
      get version() {
        return inner.core.version || OPENCODE_VERSION;
      },
      start,
      stop,
    },
  };
}
