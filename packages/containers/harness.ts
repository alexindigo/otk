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

/** Only coalesce onto an in-flight primary start while the container is still
 * running; once halted, refresh must cancel/detach the in-flight start instead
 * of awaiting it against a stopped container. */
export function shouldCoalescePrimaryRefresh(
  startingNow: boolean,
  instanceRunning: boolean,
): boolean {
  return startingNow && instanceRunning;
}

type InnerFactory = (
  paths: { serviceFile: string; db: string; statePath: string },
  externalTools: readonly ExternalToolRegistration[],
  environment: (instance: string) => EnvironmentView | undefined,
) => Harness & {
  activeSessions?(signal: AbortSignal): Promise<number>;
  placeChanged?(): Promise<void>;
};

type DockerPlaceOptions = InstancePorts & {
  config: DockerConfig;
  statePath: string;
  attachOnly?: boolean;
  loadTemplates?: () => Promise<readonly LoadedContainerTemplate[]>;
  templateStatus?: (update: TemplateUpdate | undefined) => void;
  pathOverrides?: () => readonly import("./path-overrides.ts").PathOverride[];
  credentialCommand?: CredentialCommand;
  inspectActivity?(serviceFile: string, signal: AbortSignal): Promise<number>;
};

interface DockerPlace extends DockerLifecycle {
  environmentView(instance: string): EnvironmentView | undefined;
  createPrimaryHarness(makeInner: InnerFactory): Harness;
  startPlace(bootstrap?: () => Promise<void>): Promise<void>;
  stopPlace(): Promise<void>;
}

/** Compatibility composition for callers with one combined lifetime. */
export function createDockerHarness(
  options: DockerPlaceOptions & { makeInner: InnerFactory },
): Harness & DockerLifecycle & {
  environmentView(instance: string): EnvironmentView | undefined;
} {
  const place = createDockerPlace(options);
  const primary = place.createPrimaryHarness(options.makeInner);
  return {
    ...place,
    ...primary,
    core: Object.create(primary.core, {
      start: {
        value: (sink: HarnessSink) =>
          place.startPlace(() => primary.core.start(sink)),
      },
      stop: {
        value: async () => {
          const results = await Promise.allSettled([
            primary.core.stop(),
            place.stopPlace(),
          ]);
          const failures = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : []
          );
          if (failures.length === 1) throw failures[0];
          if (failures.length) throw new AggregateError(failures);
        },
      },
    }),
  };
}

/** The running container, its watch and brokers belong to the place. */
export function createDockerPlace(options: DockerPlaceOptions): DockerPlace {
  const { config, statePath } = options;
  type Primary = {
    refresh(): Promise<void>;
    sink: HarnessSink;
    activeSessions?: (signal: AbortSignal) => Promise<number>;
  };
  let primary: Primary | undefined;
  let bootstrapPrimary: (() => Promise<void>) | undefined;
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
      void primary?.refresh().catch((error) => {
        options.log?.("warn", `Cannot attach ${config.instance}: ${error}`);
      });
      primary?.sink.capabilitiesChanged?.();
    },
  });
  const { activeServiceFile: serviceFile, db } = dockerPaths(config);
  let placeReady: Promise<void> | undefined;
  let startup: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let boot: AbortController | undefined;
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
      boot?.signal,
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
      if (primary?.activeSessions) return primary.activeSessions(current);
      if (options.inspectActivity) {
        return options.inspectActivity(serviceFile, current);
      }
      throw new Error("Cannot verify active sessions");
    });
    options.templateStatus?.(undefined);
  }
  const release = async () => {
    callbacks.stop();
    if (boot) await instance.stop();
  };
  const connect = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!instance.running) return;
    const bootstrap = bootstrapPrimary;
    bootstrapPrimary = undefined;
    if (bootstrap) await bootstrap();
    signal.throwIfAborted();
    if (!instance.running) return;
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
      await connect(lifetime);
    } catch (error) {
      if (!lifetime.aborted) await attachFailed(error, lifetime);
    }
  }

  function startRetry(
    failure: VerificationUnavailable,
    signal: AbortSignal,
  ) {
    if (reattach || signal.aborted) return;
    const owner: AttachRetry = {
      abort: new AbortController(),
      failure,
      done: Promise.resolve().then(() => retryAttach(owner, signal))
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

  const startPlace = async (bootstrap?: () => Promise<void>): Promise<void> => {
    if (startup || stopping) {
      throw new Error("Docker place has already started or stopped");
    }
    boot = new AbortController();
    bootstrapPrimary = bootstrap;
    const signal = boot.signal;
    const ready = Promise.withResolvers<void>();
    placeReady = ready.promise;
    void placeReady.catch(() => {});
    startup = (async () => {
      try {
        await instance.start(signal, false, options.attachOnly);
        ready.resolve();
        await connect(signal);
      } catch (error) {
        if (options.attachOnly && !signal.aborted) {
          if (error instanceof VerificationUnavailable) {
            startRetry(error, signal);
          } else await attachFailed(error, signal);
          ready.resolve();
          return;
        }
        if (error instanceof NeedsRecovery) {
          options.log?.(
            "warn",
            `${config.instance} needs recovery: ${error.message}`,
          );
          ready.resolve();
          return;
        }
        let failure: unknown = error;
        try {
          await release();
        } catch (cleanup) {
          failure = new AggregateError(
            [error, cleanup],
            "Docker harness startup and cleanup failed",
          );
        }
        ready.reject(failure);
        throw failure;
      } finally {
        ready.resolve();
      }
    })();
    await startup;
    if (options.loadTemplates && !signal.aborted) {
      refreshTemplateUpdate();
      templateTimer = setInterval(refreshTemplateUpdate, 2_000);
    }
  };
  const stopPlace = () =>
    stopping ??= (async () => {
      boot?.abort();
      clearInterval(templateTimer);
      const retryStop = Promise.allSettled([cancelRetry()]);
      await startup?.catch(() => {});
      await control?.catch(() => {});
      await refreshing;
      await retryStop;
      await release();
    })();
  function change(action: "start" | "stop" | "apply") {
    if (!boot || stopping || control) {
      return Promise.reject(
        new OperationFailure(
          "rejected",
          "container-busy",
          new Error("Container lifecycle is busy"),
        ),
      );
    }
    const signal = boot.signal;
    templateEpoch++;
    let paused: VerificationUnavailable | undefined;
    return control = (async () => {
      if (action === "stop") {
        await placeReady;
        signal.throwIfAborted();
        paused = await cancelRetry();
        signal.throwIfAborted();
        await instance.halt(signal);
        await primary?.refresh();
        await startup?.catch(() => {});
      } else {
        await startup;
        signal.throwIfAborted();
        paused = await cancelRetry();
        signal.throwIfAborted();
        if (action === "apply") {
          await applyTemplate(signal);
          await connect(signal);
          if (paused && !instance.running) startRetry(paused, signal);
        } else if (!instance.running || bootstrapPrimary) {
          if (!instance.running) {
            await instance.stop(); // join a retired watcher before installing a new one
            await instance.start(signal, true);
          }
          await connect(signal);
        }
      }
    })().catch((error) => {
      if (error instanceof VerificationUnavailable && options.attachOnly) {
        if (!instance.running) startRetry(error, signal);
        throw error;
      }
      if (
        paused && action === "apply" && !instance.running &&
        !(error instanceof NeedsRecovery)
      ) {
        startRetry(paused, signal);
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
  function createPrimaryHarness(makeInner: InnerFactory): Harness {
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
    let owner: Primary | undefined;
    let starting: Promise<void> | undefined;
    let startingNow = false;
    let startingFailed = false;
    let currentAttempt: { cancelled: boolean } | undefined;
    let cancelling: Promise<void> | undefined;
    let retired: Promise<void> | undefined;
    function refresh(): Promise<void> {
      if (retired || primary !== owner || !owner) return Promise.resolve();
      if (cancelling) {
        return instance.running ? cancelling.then(() => refresh()) : cancelling;
      }
      if (starting) {
        if (shouldCoalescePrimaryRefresh(startingNow, instance.running)) {
          return starting;
        }
        if (inner.placeChanged) {
          if (currentAttempt) currentAttempt.cancelled = true;
          return inner.placeChanged();
        }
        if (!instance.running) {
          if (startingNow) {
            if (currentAttempt) currentAttempt.cancelled = true;
            const pending = starting;
            return cancelling = Promise.resolve()
              .then(() => inner.core.stop())
              .finally(async () => {
                await pending.catch(() => {});
                if (starting === pending) {
                  starting = undefined;
                  startingFailed = false;
                }
                cancelling = undefined;
              });
          }
          if (startingFailed) {
            starting = undefined;
            startingFailed = false;
            return Promise.resolve();
          }
          return starting;
        }
        if (!startingFailed) return starting;
        starting = undefined;
        startingFailed = false;
      }
      if (!instance.running) return Promise.resolve();
      const sink = owner.sink;
      startingNow = true;
      startingFailed = false;
      currentAttempt = { cancelled: false };
      const current = Promise.resolve().then(() => {
        if (!retired) return inner.core.start(sink);
      }).catch((error) => {
        if (starting === current) startingFailed = true;
        throw error;
      }).finally(() => {
        if (starting === current) startingNow = false;
      });
      starting = current;
      return current;
    }
    async function start(sink: HarnessSink): Promise<void> {
      if (primary || owner || retired) {
        throw new Error("A primary adapter is already attached or retired");
      }
      primary = owner = {
        refresh,
        sink,
        activeSessions: inner.activeSessions?.bind(inner),
      };
      let attempt: typeof currentAttempt;
      try {
        const pending = refresh();
        attempt = currentAttempt;
        await pending;
      } catch (error) {
        if (attempt?.cancelled || !instance.running && !retired) return;
        try {
          await stop();
        } catch (cleanup) {
          throw new AggregateError(
            [error, cleanup],
            "Primary adapter cleanup failed",
          );
        }
        throw error;
      }
    }
    function stop(): Promise<void> {
      if (retired) return retired;
      if (owner && primary === owner) primary = undefined;
      return retired = (async () => {
        await cancelling?.catch(() => {});
        if (!starting) return;
        try {
          await inner.core.stop();
        } finally {
          await starting.catch(() => {});
        }
      })();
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
      storage: inner.storage?.bind(inner),
      catalogSnapshots: inner.catalogSnapshots?.bind(inner),
      capabilities: Object.freeze({ ...inherited, ...registry.capabilities }),
      // Keep hosted getters (snapshot and creation witness) live across starts.
      core: Object.create(inner.core, {
        kind: { value: "opencode-in-docker" },
        version: { get: () => instance.admittedVersion ?? inner.core.version },
        start: { value: start },
        stop: { value: stop },
      }),
    };
  }
  return {
    environmentView,
    createPrimaryHarness,
    startPlace,
    stopPlace,
    startContainer: () => change("start"),
    stopContainer: () => change("stop"),
    applyContainerTemplate: () => change("apply"),
    currentTemplateChanges,
    activeMounts: () => instance.activeMounts,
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
