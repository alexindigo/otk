// SPDX-License-Identifier: LGPL-3.0-only
import {
  CapabilityRegistry,
  type CredentialCommand,
  externalToolCommands,
  type ExternalToolRegistration,
  type Harness,
  type HarnessSink,
} from "@otk/harness";
import { OperationFailure } from "@otk/protocol";
import { setTimeout as delay } from "node:timers/promises";
import type { DockerConfig } from "./config.ts";
import { OPENCODE_VERSION } from "./templates.ts";
import { DockerInstance, dockerPaths, type InstancePorts } from "./instance.ts";
import { relayProviders } from "./callbacks.ts";
import { InstanceTcpRelays } from "./tcp-routes.ts";
import { NeedsRecovery } from "./snapshot.ts";
import { VerificationUnavailable } from "./verification.ts";
import type { LoadedContainerTemplate } from "./template.ts";
import type { TemplateUpdate } from "./template-changes.ts";
import type { EnvironmentView } from "@otk/contract";
import {
  containerEnvironmentView,
  type ContainerStart,
} from "./environment-view.ts";

export interface DockerLifecycle {
  startContainer(): Promise<void>;
  stopContainer(): Promise<void>;
  applyContainerTemplate(): Promise<void>;
  currentTemplateChanges(): Promise<
    import("@otk/protocol").ContainerTemplateStatus
  >;
  activeMounts(): readonly string[] | undefined;
}

export const dockerDisplayName = "OpenCode";

export function createDockerHarness(
  options: InstancePorts & {
    config: DockerConfig;
    statePath: string;
    attachOnly?: boolean;
    loadTemplates?: () => Promise<readonly LoadedContainerTemplate[]>;
    templateStatus?: (update: TemplateUpdate | undefined) => void;
    pathOverrides?: () => readonly import("./path-overrides.ts").PathOverride[];
    credentialCommand?: CredentialCommand;
    makeInner(
      paths: { serviceFile: string; db: string; statePath: string },
      externalTools: readonly ExternalToolRegistration[],
      environment: (instance: string) => EnvironmentView | undefined,
    ): Harness & {
      activeSessions?(signal: AbortSignal): Promise<number>;
      placeChanged?(): Promise<void>;
    };
  },
): Harness & DockerLifecycle & {
  environmentView(instance: string): EnvironmentView | undefined;
} {
  const { config, statePath, makeInner } = options;
  let capabilitySink: HarnessSink | undefined;
  let place: ContainerStart | undefined;
  function environmentView(owner: string) {
    if (!place) return;
    return containerEnvironmentView({
      profile: { key: config.instance, home: config.home },
      instance: owner,
      fileBinds: instance.fileBinds,
      status: function status() {
        return place;
      },
    });
  }
  const callbacks = new InstanceTcpRelays(
    `otk-oc-${config.instance}`,
    () => instance.network,
    () => instance.runningContainerID,
  );
  const instance = new DockerInstance(config, {
    ...options,
    status: function status(status, cause, start) {
      place = start;
      if (status !== "running") callbacks.stop();
      options.status?.(status, cause, start);
      innerPlaceChanged();
      capabilitySink?.capabilitiesChanged?.();
    },
  });
  const { activeServiceFile: serviceFile, db } = dockerPaths(config);
  // Capabilities and storage are needed by application composition before
  // start. The stock adapter's constructor performs no discovery or I/O.
  const inner = makeInner(
    { serviceFile, db, statePath },
    externalToolCommands(
      config.home,
      "container",
      instance.externalStatus.bind(instance),
      instance.externalSignIn.bind(instance),
      options.credentialCommand,
    ),
    environmentView,
  );
  let startup: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let boot: AbortController | undefined;
  type InnerBoot = { stopping?: Promise<void> };
  let innerBoot: InnerBoot | undefined;
  function innerPlaceChanged() {
    if (!innerBoot) return;
    void inner.placeChanged?.().catch((error) => {
      options.log?.("warn", `Cannot attach ${config.instance}: ${error}`);
    });
  }
  type AttachRetry = {
    abort: AbortController;
    failure: VerificationUnavailable;
    done: Promise<void>;
  };
  let reattach: AttachRetry | undefined;
  let control: Promise<void> | undefined;
  let templateTimer: ReturnType<typeof setInterval> | undefined;
  let refreshing: Promise<void> | undefined;
  let templateEpoch = 0;
  async function readTemplateUpdate() {
    if (!options.loadTemplates) return;
    return await instance.templateUpdate(
      await options.loadTemplates(),
      options.pathOverrides?.(),
    );
  }
  async function currentTemplateChanges() {
    templateEpoch++;
    try {
      const update = await readTemplateUpdate();
      return !update
        ? {}
        : "error" in update
        ? { templateError: update.error }
        : { templateChanged: update.changes };
    } catch {
      return {};
    }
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
  function retireInner(attempt = innerBoot): Promise<void> {
    return attempt
      ? attempt.stopping ??= Promise.resolve().then(() => inner.core.stop())
      : Promise.resolve();
  }
  const release = async () => {
    callbacks.stop();
    try {
      await retireInner();
    } finally {
      if (boot) await instance.stop();
    }
  };
  const connect = async (sink: HarnessSink, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!instance.running) return;
    if (!innerBoot) {
      const attempt = innerBoot = {};
      try {
        await inner.core.start(sink);
      } catch (error) {
        try {
          await retireInner(attempt);
        } finally {
          innerBoot = undefined;
        }
        throw error;
      }
    } else await inner.placeChanged?.();
    signal.throwIfAborted();
    instance.watch(signal);
  };
  async function attachFailed(error: unknown, signal: AbortSignal) {
    // Keep the outer owner available for explicit controls after failed proof.
    await instance.stop();
    if (signal.aborted) return;
    if (error instanceof NeedsRecovery) {
      options.log?.(
        "warn",
        `${config.instance} needs recovery: ${error.message}`,
      );
    }
    options.status?.(
      error instanceof NeedsRecovery ? "needs-recovery" : "error",
      error,
    );
  }

  async function retryAttach(
    owner: AttachRetry,
    sink: HarnessSink,
    lifetime: AbortSignal,
  ) {
    const signal = AbortSignal.any([lifetime, owner.abort.signal]);
    const sleep = options.sleep ??
      ((ms, signal) => delay(ms, undefined, { signal }));
    try {
      for (
        let backoff = 1000;
        !signal.aborted;
        backoff = Math.min(backoff * 2, 30_000)
      ) {
        options.log?.(
          "warn",
          `${config.instance} reattach retry in ${backoff}ms: ${owner.failure.message}`,
        );
        await sleep(backoff, signal);
        signal.throwIfAborted();
        try {
          // Every probe window re-establishes ownership and the launch identity.
          await instance.start(signal, false, true);
          break;
        } catch (error) {
          if (!(error instanceof VerificationUnavailable)) throw error;
          owner.failure = error;
        }
      }
    } catch (error) {
      if (!signal.aborted) await attachFailed(error, lifetime);
      return;
    }
    if (lifetime.aborted || !instance.running) return;
    // Publication commits admission. Even if an explicit control cancelled its
    // probe signal at that edge, it must join the committed inner bootstrap.
    try {
      await connect(sink, lifetime);
    } catch (error) {
      if (!lifetime.aborted) await attachFailed(error, lifetime);
    }
  }

  function startRetry(
    failure: VerificationUnavailable,
    sink: HarnessSink,
    signal: AbortSignal,
  ) {
    if (reattach || signal.aborted) return;
    const owner: AttachRetry = {
      abort: new AbortController(),
      failure,
      done: Promise.resolve().then(() => retryAttach(owner, sink, signal))
        .finally(() => reattach = undefined),
    };
    reattach = owner;
    void owner.done.catch((error) => {
      if (!signal.aborted) options.status?.("error", error);
    });
    options.status?.("starting");
  }

  async function cancelRetry(): Promise<VerificationUnavailable | undefined> {
    const owner = reattach;
    owner?.abort.abort();
    await owner?.done;
    return owner?.failure;
  }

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
          if (error instanceof VerificationUnavailable) {
            startRetry(error, sink, signal);
          } else await attachFailed(error, signal);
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
      // The inner start can be awaiting its stream. Retire it before joining
      // any outer operation that might be awaiting that bootstrap.
      const innerStop = Promise.allSettled([retireInner()]);
      const retryStop = Promise.allSettled([cancelRetry()]);
      await startup?.catch(() => {});
      await control?.catch(() => {});
      await refreshing;
      await retryStop;
      try {
        const [retired] = await innerStop;
        if (retired.status === "rejected") throw retired.reason;
      } finally {
        callbacks.stop();
        if (boot) await instance.stop();
      }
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
    let paused: VerificationUnavailable | undefined;
    return control = (async () => {
      await startup;
      signal.throwIfAborted();
      paused = await cancelRetry();
      signal.throwIfAborted();
      if (action === "stop") {
        await instance.halt(signal);
        await inner.placeChanged?.();
      } else if (action === "apply") {
        await applyTemplate(signal);
        await connect(sink, signal);
        if (paused && !instance.running) startRetry(paused, sink, signal);
      } else if (!instance.running || !innerBoot) {
        if (!instance.running) {
          await instance.stop(); // join a retired watcher before installing a new one
          await instance.start(signal, true);
        }
        await connect(sink, signal);
      }
    })().catch((error) => {
      if (error instanceof VerificationUnavailable && options.attachOnly) {
        if (!instance.running) startRetry(error, sink, signal);
        throw error;
      }
      if (
        paused && action === "apply" && !instance.running &&
        !(error instanceof NeedsRecovery)
      ) {
        startRetry(paused, sink, signal);
      }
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
            throw providerLoginFailure(error, instance.loginCommands);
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
    environmentView,
    startContainer: () => change("start"),
    stopContainer: () => change("stop"),
    applyContainerTemplate: () => change("apply"),
    currentTemplateChanges,
    activeMounts: () => instance.activeMounts,
    storage: inner.storage?.bind(inner),
    catalogSnapshots: inner.catalogSnapshots?.bind(inner),
    capabilities: Object.freeze({ ...inherited, ...registry.capabilities }),
    // Keep hosted getters (snapshot and creation witness) live across starts.
    core: Object.create(inner.core, {
      kind: { value: "opencode-in-docker" },
      // Before the first connection, the stock adapter has no observed
      // version yet; our successful launch required the pinned version.
      version: { get: () => inner.core.version || OPENCODE_VERSION },
      start: { value: start },
      stop: { value: stop },
    }),
  };
}

/** A configured login hint belongs only to an explicitly classified provider failure. */
function providerLoginFailure(
  error: unknown,
  commands: readonly string[],
): unknown {
  if (
    !commands.length || !(error instanceof OperationFailure) ||
    error.outcome !== "rejected" ||
    !(error.providerLoginRequired || hasProviderAuthCause(error.cause))
  ) return error;
  return new OperationFailure(
    error.outcome,
    error.code,
    error.cause,
    {
      ...error.facts,
      reason: `${
        error.facts?.reason ?? "Provider authentication failed"
      }\nLog in: ${commands.join("; ")}`,
    },
    error.diagnosticID,
  );
}

/** Older harnesses may still attach their structured provider failure directly. */
function hasProviderAuthCause(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const value = cause as { _tag?: string; detail?: { kind?: string } };
  return value.detail?.kind === "ProviderAuthError" ||
    value._tag === "ProviderAuthError";
}
