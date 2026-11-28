// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness, HarnessSink } from "@otk/harness";
import { OperationFailure } from "@otk/protocol";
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
  const prompt = inner.capabilities.prompt;
  const capabilities = prompt
    ? Object.freeze({
      ...inner.capabilities,
      prompt: {
        ...prompt,
        prompt: async (...args: Parameters<typeof prompt.prompt>) => {
          try {
            return await prompt.prompt(...args);
          } catch (error) {
            const commands = instance.loginCommands;
            if (
              commands.length && error instanceof OperationFailure &&
              error.outcome === "rejected" && providerAuth(error.cause)
            ) {
              const reason = `${
                error.facts?.reason ?? "Provider authentication failed"
              }\nLog in: ${commands.join("; ")}`;
              throw new OperationFailure(
                error.outcome,
                error.code,
                error.cause,
                {
                  ...error.facts,
                  reason,
                },
                error.diagnosticID,
              );
            }
            throw error;
          }
        },
      },
    })
    : inner.capabilities;
  return {
    storage: inner.storage?.bind(inner),
    capabilities,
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

// V2's public rejection carries structured provider metadata on its cause.
// Do not infer authentication from prose or an arbitrary 401.
function providerAuth(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const value = cause as { _tag?: string; detail?: { kind?: string } };
  return value.detail?.kind === "ProviderAuthError" ||
    value._tag === "ProviderAuthError";
}
