// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import type { Harness, HarnessSink } from "@otk/harness";
import { bounded } from "../../../tests/support/resources.ts";
import { dockerConfig } from "../config.ts";
import {
  createDockerHarness,
  createDockerPlace,
  shouldCoalescePrimaryRefresh,
} from "../harness.ts";
import { DockerInstance, dockerPaths } from "../instance.ts";
import type { PodmanRunner } from "../podman.ts";
import {
  type ContainerTemplate,
  validateContainerTemplate,
} from "../template.ts";

const containerID = "a".repeat(64);
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const failed = (stderr = "", code = 125) => ({ code, stdout: "", stderr });
const published = (port = 41414) => ok(`127.0.0.1:${port}`);
const info = (version = "2.2.6", pid = 1) => Response.json({ version, pid });
const sink = {} as HarnessSink;

const whenAborted = (signal?: AbortSignal) =>
  new Promise<ReturnType<typeof ok>>((resolve) => {
    if (signal?.aborted) resolve(ok());
    else signal?.addEventListener("abort", () => resolve(ok()), { once: true });
  });

async function withBundledFixture(
  run: (value: {
    root: string;
    config: Awaited<ReturnType<typeof dockerConfig>>;
    template: ContainerTemplate;
  }) => Promise<void>,
) {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(root, "project"));
    const env = { HOME: root, XDG_DATA_HOME: join(root, "xdg-data") };
    const template: ContainerTemplate = {
      name: "bundled-fixture",
      label: "Bundled Fixture",
      image: "localhost/bundled-fixture:latest",
      network: "pasta",
      mounts: ["~/project"],
      shared: [],
      readonly: [],
      env: [],
    };
    const config = await dockerConfig(
      validateContainerTemplate(template, "bundled-fixture"),
      "work",
      env,
    );
    await run({ root, config, template });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function fakeContainer(config: Awaited<ReturnType<typeof dockerConfig>>) {
  const paths = dockerPaths(config);
  const calls: Array<readonly string[]> = [];
  const container = {
    Id: containerID,
    Config: { Labels: {} as Record<string, string>, Env: [] as string[] },
    State: {
      Status: "running",
      Running: true,
      StartedAt: "2026-12-11T19:00:00Z",
    },
    Mounts: [{
      Type: "bind",
      Source: paths.home,
      Destination: config.home,
      RW: true,
    }],
  };
  let present = false;
  const runner: PodmanRunner = async (args, opts) => {
    calls.push(args);
    if (args[1] === "exists") return present ? ok() : failed("", 1);
    if (args[1] === "inspect") return ok(JSON.stringify([container]));
    if (args[0] === "port") return published();
    if (args[0] === "run") {
      present = true;
      container.Config = {
        Labels: Object.fromEntries(
          args.flatMap((arg, i) =>
            arg === "--label" ? [args[i + 1].split("=")] : []
          ),
        ),
        Env: (await Deno.readTextFile(paths.env)).trim().split("\n"),
      };
      container.State = {
        Status: "running",
        Running: true,
        StartedAt: "2026-12-11T19:00:00Z",
      };
      return ok(containerID);
    }
    if (args[0] === "wait") return await whenAborted(opts?.signal);
    if (args[0] === "stop") {
      container.State = {
        ...container.State,
        Status: "exited",
        Running: false,
      };
      return ok();
    }
    if (args[0] === "start") {
      container.State = {
        Status: "running",
        Running: true,
        StartedAt: "2026-12-11T19:01:00Z",
      };
      return ok();
    }
    if (args[0] === "rm") {
      present = false;
      return ok();
    }
    throw new Error(`Unexpected Podman call: ${args[0]}`);
  };
  return { container, runner, calls };
}

async function recordedContainer(
  config: Awaited<ReturnType<typeof dockerConfig>>,
) {
  const fake = fakeContainer(config);
  const first = new DockerInstance(config, {
    runner: fake.runner,
    fetcher: () => Promise.resolve(info()),
  });
  try {
    await first.start(new AbortController().signal);
  } finally {
    await first.stop();
  }
  assert(fake.container.State.Running);
  fake.calls.length = 0;
  return fake;
}

function stubInner(
  core: Partial<Harness["core"]> = {},
  extra: { placeChanged?(): Promise<void> } = {},
): Harness & { placeChanged?(): Promise<void> } {
  return {
    capabilities: {},
    storage() {},
    ...extra,
    core: {
      kind: "stock",
      version: "2.2.6",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      ...core,
    } as Harness["core"],
  };
}

Deno.test("shouldCoalescePrimaryRefresh coalesces only while starting and container is still running", () => {
  assertEquals(shouldCoalescePrimaryRefresh(true, true), true);
  assertEquals(shouldCoalescePrimaryRefresh(true, false), false);
  assertEquals(shouldCoalescePrimaryRefresh(false, true), false);
  assertEquals(shouldCoalescePrimaryRefresh(false, false), false);
});

Deno.test("createDockerPlace stopContainer halts and stops a supervised non-blocking inner stream cleanly", () =>
  withBundledFixture(async ({ root, config }) => {
    const fake = await recordedContainer(config);
    const events: string[] = [];
    let streamRunning = false;
    const place = createDockerPlace({
      config,
      statePath: root,
      attachOnly: true,
      runner: fake.runner,
      fetcher: () => Promise.resolve(info()),
    });
    const primary = place.createPrimaryHarness(() =>
      stubInner(
        {
          start() {
            events.push("inner.start");
            streamRunning = true;
            return Promise.resolve();
          },
          stop() {
            events.push("inner.stop");
            streamRunning = false;
            return Promise.resolve();
          },
        },
        {
          placeChanged() {
            events.push("inner.placeChanged");
            streamRunning = false;
            return Promise.resolve();
          },
        },
      )
    );
    try {
      await place.startPlace();
      await primary.core.start(sink);
      assertEquals(streamRunning, true);
      await bounded("supervised stopContainer", place.stopContainer());
      assertEquals(fake.container.State.Running, false);
      assertEquals(streamRunning, false);
      assertEquals(events.includes("inner.placeChanged"), true);
    } finally {
      await primary.core.stop();
      await place.stopPlace();
    }
  }));

Deno.test("createDockerPlace stopContainer cancels blocking inner.core.start via placeChanged without retiring primary, then startContainer reattaches", () =>
  withBundledFixture(async ({ root, config }) => {
    const fake = await recordedContainer(config);
    let startAttempts = 0;
    let placeChangedCalls = 0;
    let currentAbort: AbortController | undefined;
    const firstEntered = Promise.withResolvers<void>();
    const secondEntered = Promise.withResolvers<void>();
    const place = createDockerPlace({
      config,
      statePath: root,
      attachOnly: true,
      runner: fake.runner,
      fetcher: () => Promise.resolve(info()),
    });
    const primary = place.createPrimaryHarness(() =>
      stubInner(
        {
          start() {
            startAttempts++;
            if (startAttempts === 1) {
              const controller = currentAbort = new AbortController();
              firstEntered.resolve();
              return new Promise<void>((_resolve, reject) => {
                controller.signal.addEventListener(
                  "abort",
                  () => reject(new Error("place changed")),
                  { once: true },
                );
              });
            }
            secondEntered.resolve();
            return Promise.resolve();
          },
        },
        {
          placeChanged() {
            placeChangedCalls++;
            if (currentAbort && !currentAbort.signal.aborted) {
              currentAbort.abort();
            } else if (
              startAttempts === 1 && fake.container.State.Running
            ) {
              // Container restarted: re-enter start cleanly.
              startAttempts++;
              secondEntered.resolve();
            }
            return Promise.resolve();
          },
        },
      )
    );
    try {
      await place.startPlace();
      const starting = primary.core.start(sink);
      await bounded("first blocking start entered", firstEntered.promise);
      await bounded(
        "stopContainer cancels blocking start",
        place.stopContainer(),
      );
      await bounded("primary.core.start resolves cleanly on halt", starting);
      assertEquals(fake.container.State.Running, false);
      assertEquals(startAttempts, 1);
      assertEquals(placeChangedCalls >= 1, true);
      await bounded(
        "startContainer reattaches primary",
        place.startContainer(),
      );
      await bounded("second start observed", secondEntered.promise);
      assertEquals(fake.container.State.Running, true);
      assertEquals(startAttempts, 2);
    } finally {
      await primary.core.stop();
      await place.stopPlace();
    }
  }));

Deno.test("template replacement survives late rejection of a cancelled primary start", async function cancelledStartReplacement() {
  for (const cancellation of ["placeChanged", "stop"] as const) {
    await withBundledFixture(async ({ root, config, template }) => {
      const fake = await recordedContainer(config);
      const firstEntered = Promise.withResolvers<void>();
      const firstStart = Promise.withResolvers<void>();
      const replacementAttached = Promise.withResolvers<void>();
      let cancelled = false;
      let stopCalls = 0;
      let startAttempts = 0;
      let attachedService: string | undefined;
      let currentPort = 41414;
      const replacement = "localhost/replacement:latest";
      const runner: PodmanRunner = async (args, opts) => {
        if (args[0] === "port") return published(currentPort);
        const result = await fake.runner(args, opts);
        if (args[0] === "run") currentPort = 42424;
        return result;
      };
      const place = createDockerPlace({
        config,
        statePath: root,
        attachOnly: true,
        runner,
        fetcher: () => Promise.resolve(info()),
        inspectActivity: () => Promise.resolve(0),
        loadTemplates: () =>
          Promise.resolve([{
            name: template.name,
            template: validateContainerTemplate(
              { ...template, image: replacement },
              template.name,
            ),
          }]),
      });
      async function attachReplacement() {
        if (cancelled && fake.container.State.Running) {
          attachedService = await Deno.readTextFile(
            dockerPaths(config).activeServiceFile,
          );
          replacementAttached.resolve();
        }
      }
      const primary = place.createPrimaryHarness(() =>
        stubInner(
          {
            start() {
              startAttempts++;
              if (startAttempts === 1) {
                firstEntered.resolve();
                return firstStart.promise;
              }
              return attachReplacement();
            },
            stop() {
              stopCalls++;
              cancelled = true;
              attachedService = undefined;
              return Promise.resolve();
            },
          },
          cancellation === "placeChanged"
            ? {
              placeChanged() {
                if (!fake.container.State.Running) {
                  cancelled = true;
                  return firstStart.promise.catch(() => {}).then(
                    attachReplacement,
                  );
                }
                return attachReplacement();
              },
            }
            : {},
        )
      );
      let starting: Promise<void> | undefined;
      try {
        await place.startPlace();
        starting = primary.core.start(sink);
        void starting.catch(() => {});
        await bounded("original start entered", firstEntered.promise);
        await bounded("replacement admitted", place.applyContainerTemplate());
        assertEquals(cancelled, true);
        assertEquals(fake.container.State.Running, true);
        assertEquals(
          fake.calls.some((args) =>
            args[0] === "run" && args.includes(replacement)
          ),
          true,
        );
        const stopsBeforeRejection = stopCalls;
        firstStart.reject(new Error("cancelled original start rejected late"));
        await bounded("cancelled start settles cleanly", starting);
        await bounded(
          `${cancellation} primary attaches replacement`,
          replacementAttached.promise,
        );
        assertStringIncludes(attachedService ?? "", "http://127.0.0.1:42424");
        assertEquals(stopCalls, stopsBeforeRejection);
        assertEquals(startAttempts, cancellation === "stop" ? 2 : 1);
      } finally {
        firstStart.reject(new Error("cleanup"));
        await starting?.catch(() => {});
        await primary.core.stop();
        await place.stopPlace();
      }
    });
  }
});

Deno.test("uncancelled primary start failure retires the primary while the container is running", () =>
  withBundledFixture(async ({ root, config }) => {
    const fake = await recordedContainer(config);
    const failure = new Error("startup failed");
    let stopCalls = 0;
    const place = createDockerPlace({
      config,
      statePath: root,
      attachOnly: true,
      runner: fake.runner,
      fetcher: () => Promise.resolve(info()),
    });
    const primary = place.createPrimaryHarness(() =>
      stubInner({
        start: () => Promise.reject(failure),
        stop() {
          stopCalls++;
          return Promise.resolve();
        },
      })
    );
    try {
      await place.startPlace();
      assertEquals(
        await assertRejects(() => primary.core.start(sink)),
        failure,
      );
      assertEquals(fake.container.State.Running, true);
      assertEquals(stopCalls, 1);
      await assertRejects(
        () => primary.core.start(sink),
        Error,
        "already attached or retired",
      );
    } finally {
      await primary.core.stop();
      await place.stopPlace();
    }
  }));

Deno.test("createDockerPlace stopContainer deduplicates bare inner.core.stop fallback, serializes cancelling race, and startContainer starts fresh", () =>
  withBundledFixture(async ({ root, config }) => {
    const fake = await recordedContainer(config);
    let startAttempts = 0;
    let stopCalls = 0;
    const firstEntered = Promise.withResolvers<void>();
    const stopEntered = Promise.withResolvers<void>();
    const releaseStop = Promise.withResolvers<void>();
    let rejectFirstStart: ((error: unknown) => void) | undefined;
    const place = createDockerPlace({
      config,
      statePath: root,
      attachOnly: true,
      runner: fake.runner,
      fetcher: () => Promise.resolve(info()),
    });
    const primary = place.createPrimaryHarness(() =>
      stubInner({
        start() {
          startAttempts++;
          if (startAttempts === 1) {
            firstEntered.resolve();
            return new Promise<void>((_resolve, reject) => {
              rejectFirstStart = reject;
            });
          }
          return Promise.resolve();
        },
        async stop() {
          stopCalls++;
          if (stopCalls === 1) {
            stopEntered.resolve();
            await releaseStop.promise;
            rejectFirstStart?.(new Error("stopped during halt"));
          }
        },
      })
    );
    try {
      await place.startPlace();
      const starting = primary.core.start(sink);
      await bounded("first bare blocking start entered", firstEntered.promise);
      const stoppingContainer = place.stopContainer();
      await bounded("fallback inner.core.stop entered", stopEntered.promise);
      // Release cancellation; status("stopped") and explicit stopContainer() share cancelling.
      releaseStop.resolve();
      await bounded("stopContainer completes", stoppingContainer);
      await bounded("primary.core.start settles without retiring", starting);
      assertEquals(stopCalls, 1);
      assertEquals(fake.container.State.Running, false);
      // Subsequent startContainer() must start inner.core.start fresh (attempt 2).
      await bounded("startContainer restarts fresh", place.startContainer());
      assertEquals(fake.container.State.Running, true);
      assertEquals(startAttempts, 2);
    } finally {
      releaseStop.resolve();
      await primary.core.stop();
      await place.stopPlace();
    }
  }));

Deno.test("createDockerHarness stopContainer does not deadlock on initial blocking bootstrap and startContainer reattaches cleanly", () =>
  withBundledFixture(async ({ root, config }) => {
    const fake = await recordedContainer(config);
    let startAttempts = 0;
    let stopCalls = 0;
    const firstEntered = Promise.withResolvers<void>();
    let rejectFirstStart: ((error: unknown) => void) | undefined;
    const harness = createDockerHarness({
      config,
      statePath: root,
      attachOnly: true,
      runner: fake.runner,
      fetcher: () => Promise.resolve(info()),
      makeInner: () =>
        stubInner({
          start() {
            startAttempts++;
            if (startAttempts === 1) {
              firstEntered.resolve();
              return new Promise<void>((_resolve, reject) => {
                rejectFirstStart = reject;
              });
            }
            return Promise.resolve();
          },
          stop() {
            stopCalls++;
            if (stopCalls === 1) {
              rejectFirstStart?.(new Error("aborted on container stop"));
            }
            return Promise.resolve();
          },
        }),
    });
    const starting = harness.core.start(sink);
    try {
      await bounded(
        "initial bootstrap entered inner.core.start",
        firstEntered.promise,
      );
      await bounded(
        "stopContainer does not deadlock on initial startup",
        harness.stopContainer(),
      );
      await bounded("initial harness.core.start settles cleanly", starting);
      assertEquals(fake.container.State.Running, false);
      assertEquals(stopCalls, 1);
      await bounded(
        "startContainer reattaches after halt",
        harness.startContainer(),
      );
      assertEquals(fake.container.State.Running, true);
      assertEquals(startAttempts, 2);
    } finally {
      rejectFirstStart?.(new Error("cleanup"));
      await starting.catch(() => {});
      await harness.core.stop();
    }
  }));

Deno.test("stopContainer during failing attachOnly instance.start waits for attachFailed before halting", () =>
  withBundledFixture(async ({ root, config }) => {
    const fake = await recordedContainer(config);
    const probeEntered = Promise.withResolvers<void>();
    const releaseProbe = Promise.withResolvers<void>();
    const order: string[] = [];
    const runner: PodmanRunner = (args, opts) => {
      if (args[0] === "stop") order.push("halt.stop");
      return fake.runner(args, opts);
    };
    let fetchCalls = 0;
    const place = createDockerPlace({
      config,
      statePath: root,
      attachOnly: true,
      runner,
      fetcher: async () => {
        fetchCalls++;
        if (fetchCalls === 1) {
          probeEntered.resolve();
          await releaseProbe.promise;
          order.push("start.fail");
          return new Response("Unauthorized", { status: 401 });
        }
        return info();
      },
      status(status) {
        if (status === "needs-recovery" || status === "error") {
          order.push(`attachFailed.${status}`);
        }
        if (status === "stopped") order.push("halt.stopped");
      },
    });
    const starting = place.startPlace();
    try {
      await bounded("attachOnly probe entered", probeEntered.promise);
      const stopping = place.stopContainer();
      await Promise.resolve();
      assertEquals(order, []);
      releaseProbe.resolve();
      await bounded("startPlace settles after attachFailed", starting);
      await bounded("stopContainer finishes after attachFailed", stopping);
      const failedIdx = order.findIndex((entry) =>
        entry.startsWith("attachFailed.")
      );
      const stopIdx = order.indexOf("halt.stop");
      const stoppedIdx = order.indexOf("halt.stopped");
      assertEquals(failedIdx !== -1, true);
      assertEquals(stopIdx !== -1, true);
      assertEquals(stoppedIdx !== -1, true);
      assertEquals(failedIdx < stopIdx, true);
      assertEquals(stopIdx < stoppedIdx, true);
    } finally {
      releaseProbe.resolve();
      await starting.catch(() => {});
      await place.stopPlace();
    }
  }));

Deno.test("stopContainer during fatal non-attachOnly instance.start waits for release and rejects with exact failure", () =>
  withBundledFixture(async ({ root, config }) => {
    const runEntered = Promise.withResolvers<void>();
    const releaseRun = Promise.withResolvers<void>();
    const fatal = new Error("fatal container run failure");
    let haltSeen = false;
    const runner: PodmanRunner = (args) => {
      if (args[1] === "exists") return Promise.resolve(failed("", 1));
      if (args[0] === "run") {
        runEntered.resolve();
        return releaseRun.promise.then(() => {
          throw fatal;
        });
      }
      if (args[0] === "stop") {
        haltSeen = true;
        return Promise.resolve(ok());
      }
      return Promise.resolve(ok());
    };
    const place = createDockerPlace({
      config,
      statePath: root,
      attachOnly: false,
      runner,
      fetcher: () => Promise.resolve(info()),
    });
    const starting = place.startPlace();
    void starting.catch(() => {});
    try {
      await bounded("non-attachOnly run entered", runEntered.promise);
      const stopping = place.stopContainer();
      releaseRun.resolve();
      const stopErr = await assertRejects(() => stopping);
      const startErr = await assertRejects(() => starting);
      assertEquals(stopErr, fatal);
      assertEquals(startErr, fatal);
      assertEquals(haltSeen, false);
    } finally {
      releaseRun.resolve();
      await starting.catch(() => {});
      await place.stopPlace();
    }

    // Without stopContainer(), fatal startPlace() failure leaves no unhandled rejection from placeReady.
    const place2 = createDockerPlace({
      config,
      statePath: root,
      attachOnly: false,
      runner: (args) =>
        args[1] === "exists"
          ? Promise.resolve(failed("", 1))
          : Promise.reject(fatal),
      fetcher: () => Promise.resolve(info()),
    });
    try {
      const err = await assertRejects(() => place2.startPlace());
      assertEquals(err, fatal);
    } finally {
      await place2.stopPlace();
    }
  }));
