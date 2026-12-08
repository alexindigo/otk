// SPDX-License-Identifier: LGPL-3.0-only
import type { Harness, HarnessSink } from "@otk/harness";
import { CapabilityRegistry } from "@otk/harness";
import { OperationFailure } from "@otk/protocol";
import type { DockerConfig } from "./config.ts";
import { OPENCODE_VERSION } from "./templates.ts";
import { DockerInstance, dockerPaths, type InstancePorts } from "./instance.ts";
import { relayProviders } from "./callbacks.ts";
import { InstanceTcpRelays } from "./tcp-routes.ts";
import { NeedsRecovery } from "./snapshot.ts";
import type { LoadedContainerTemplate } from "./template.ts";
import type { TemplateUpdate } from "./template-changes.ts";

export interface DockerLifecycle {
  startContainer(): Promise<void>;
  stopContainer(): Promise<void>;
  applyContainerTemplate(): Promise<void>;
}

export function createDockerHarness(
  options: InstancePorts & {
    config: DockerConfig;
    statePath: string;
    attachOnly?: boolean;
    loadTemplates?: () => Promise<readonly LoadedContainerTemplate[]>;
    templateStatus?: (update: TemplateUpdate | undefined) => void;
    makeInner(
      paths: { serviceFile: string; db: string; statePath: string },
      claude: {
        home: string;
        status: DockerInstance["claudeStatus"];
        signIn: DockerInstance["claudeSignIn"];
      },
    ): Harness & { activeSessions?(signal: AbortSignal): Promise<number> };
  },
): Harness & DockerLifecycle {
  const { config, statePath, makeInner } = options;
  let capabilitySink: HarnessSink | undefined;
  const callbacks = new InstanceTcpRelays(
    `otk-oc-${config.instance}`,
    () => instance.network,
    () => instance.runningContainerID,
  );
  const instance = new DockerInstance(config, {
    ...options,
    status: (status, cause) => {
      if (status !== "running") callbacks.stop();
      options.status?.(status, cause);
      capabilitySink?.capabilitiesChanged?.();
    },
  });
  const { activeServiceFile: serviceFile, db } = dockerPaths(config);
  // Capabilities and storage are needed by application composition before
  // start. The stock adapter's constructor performs no discovery or I/O.
  const inner = makeInner({ serviceFile, db, statePath }, {
    home: config.home,
    status: instance.claudeStatus.bind(instance),
    signIn: instance.claudeSignIn.bind(instance),
  });
  let startup: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let boot: AbortController | undefined;
  let innerAttempted = false;
  let control: Promise<void> | undefined;
  let templateTimer: ReturnType<typeof setInterval> | undefined;
  let refreshing: Promise<void> | undefined;
  let templateEpoch = 0;
  async function readTemplateUpdate() {
    if (!options.loadTemplates) return;
    return await instance.templateUpdate(await options.loadTemplates());
  }
  function refreshTemplateUpdate() {
    if (!options.loadTemplates || refreshing || control || stopping) return;
    const epoch = templateEpoch;
    refreshing = readTemplateUpdate().then((update) => {
      if (!stopping && templateEpoch === epoch) {
        options.templateStatus?.(update);
      }
    }).catch(() => {
      // A missing/unverifiable launch has no trustworthy comparison baseline.
    }).finally(() => refreshing = undefined);
  }
  async function applyTemplate(signal: AbortSignal) {
    const update = await readTemplateUpdate();
    signal.throwIfAborted();
    options.templateStatus?.(update);
    if (!update) return;
    if ("error" in update) {
      throw new OperationFailure(
        "rejected",
        "container-template-invalid",
        undefined,
        {
          reason: update.error,
        },
      );
    }
    await instance.applyTemplate(update.config, signal, (current) => {
      if (!inner.activeSessions) {
        throw new Error("Cannot verify active sessions");
      }
      return inner.activeSessions(current);
    });
    options.templateStatus?.(undefined);
  }
  const release = async () => {
    callbacks.stop();
    try {
      if (innerAttempted) {
        innerAttempted = false;
        await inner.core.stop();
      }
    } finally {
      if (boot) await instance.stop();
    }
  };
  const connect = async (sink: HarnessSink, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!instance.running) return;
    if (!innerAttempted) {
      innerAttempted = true;
      try {
        await inner.core.start(sink);
      } catch (error) {
        innerAttempted = false;
        await inner.core.stop();
        throw error;
      }
    }
    signal.throwIfAborted();
    instance.watch(signal);
  };
  const start = async (sink: HarnessSink): Promise<void> => {
    if (startup || stopping) {
      throw new Error("Docker harness has already started or stopped");
    }
    boot = new AbortController();
    capabilitySink = sink;
    const signal = boot.signal;
    startup = (async () => {
      try {
        await instance.start(signal, false, options.attachOnly);
        await connect(sink, signal);
      } catch (error) {
        if (options.attachOnly && !signal.aborted) {
          // The outer lifecycle must still accept an explicit retry. It owns
          // the watcher and the inner adapter even if initial admission fails.
          await instance.stop();
          options.status?.(
            error instanceof NeedsRecovery ? "needs-recovery" : "error",
            error,
          );
          return;
        }
        if (error instanceof NeedsRecovery) {
          options.log?.(
            "warn",
            `${config.instance} needs recovery: ${error.message}`,
          );
          return;
        }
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
    if (options.loadTemplates && !signal.aborted) {
      refreshTemplateUpdate();
      templateTimer = setInterval(refreshTemplateUpdate, 2_000);
    }
  };
  const stop = () =>
    stopping ??= (async () => {
      boot?.abort();
      clearInterval(templateTimer);
      await startup?.catch(() => {});
      await control?.catch(() => {});
      await refreshing;
      await release();
    })();
  function change(action: "start" | "stop" | "apply") {
    if (!boot || !capabilitySink || stopping || control) {
      return Promise.reject(
        new OperationFailure(
          "rejected",
          "container-busy",
          new Error("Container lifecycle is busy"),
        ),
      );
    }
    const signal = boot.signal;
    const sink = capabilitySink;
    templateEpoch++;
    return control = (async () => {
      await startup;
      signal.throwIfAborted();
      if (action === "stop") {
        await instance.halt(signal);
      } else if (action === "apply") {
        await applyTemplate(signal);
        await connect(sink, signal);
      } else if (!instance.running || !innerAttempted) {
        if (!instance.running) {
          await instance.stop(); // join a retired watcher before installing a new one
          await instance.start(signal, true);
        }
        await connect(sink, signal);
      }
    })().catch((error) => {
      if (action === "apply" && !(error instanceof NeedsRecovery)) throw error;
      if (!(error instanceof NeedsRecovery)) {
        if (!signal.aborted) options.status?.("error", error);
        throw error;
      }
      options.log?.(
        "warn",
        `${config.instance} needs recovery: ${error.message}`,
      );
      throw new OperationFailure(
        "rejected",
        "container-needs-recovery",
        error,
        {
          reason: "Container needs recovery. OTK did not modify it.",
        },
      );
    }).finally(() => {
      control = undefined;
      refreshTemplateUpdate();
    });
  }
  const prompt = inner.capabilities.prompt;
  const inherited = prompt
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
  const registry = new CapabilityRegistry();
  registry.register("callbacks", callbacks);
  if (inner.capabilities.providers) {
    registry.register(
      "providers",
      relayProviders(inner.capabilities.providers, callbacks),
    );
  }
  const reason = "The session's container is not running.";
  registry.register("containerTerminal", {
    status: () =>
      instance.running ? { available: true } : { available: false, reason },
    launch: (directory, term) =>
      instance.running
        ? { argv: instance.terminalArgv(directory, term) }
        : { reason },
  });
  return {
    startContainer: () => change("start"),
    stopContainer: () => change("stop"),
    applyContainerTemplate: () => change("apply"),
    storage: inner.storage?.bind(inner),
    catalogSnapshots: inner.catalogSnapshots?.bind(inner),
    capabilities: Object.freeze({ ...inherited, ...registry.capabilities }),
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
