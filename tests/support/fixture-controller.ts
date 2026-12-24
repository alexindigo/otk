// SPDX-License-Identifier: LGPL-3.0-only
import "./fixture-diagnostics.ts";
import { decodeBase64 } from "@std/encoding/base64";
import { fromFileUrl, join, relative, resolve } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { nativeFixture } from "./native-fixture.ts";
import { submitFailureScenario } from "./request-failure-fixture.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { browserSessionID, seedBrowserSession } from "./browser-native.ts";
import { resources, withResources } from "./resources.ts";
import { WsClient } from "./ws-client.ts";
import { waitFor } from "./opencode.ts";
import { v1FirstTurnSetup } from "./v1-first-turn-setup.ts";
import { seedProviderPackages } from "./provider-cache.ts";
import { transportScenario } from "./transport-scenario.ts";
import { nativeMessageScenario } from "./native-message-scenario.ts";
import { pricedMessageProvider } from "./priced-message-provider.ts";
import { prepareProjectSettings } from "./project-settings-fixture.ts";
import { composerProfile } from "./composer-profile.ts";
import { nativeComposerScenario } from "./native-composer-scenario.ts";
import { delayedNativeRead } from "./delayed-native-read.ts";
import { heldNativeLanes } from "./held-native-lanes.ts";
import { contractScenario } from "./contract-scenario.ts";
import {
  browserOperationErrorLines,
  seedSyntheticUpgradeOtkDb,
  seedSyntheticV2Harness,
  type SyntheticV2Seed,
} from "./v2-synthetic-startup.ts";
import { transcriptConsumer } from "../reuse/transcript-consumer.ts";
import {
  type ControlRequest,
  type ControlResponse,
  type Json,
  type Profile,
  request,
  type TestLease,
} from "./fixture-control.ts";

function details(error: unknown): NonNullable<ControlResponse["error"]> {
  return error instanceof Error
    ? {
      message: error.message,
      stack: error.stack,
      causes: error instanceof AggregateError
        ? error.errors.map((e) => details(e) as unknown as Json)
        : error.cause
        ? [details(error.cause) as unknown as Json]
        : [],
    }
    : { message: String(error) };
}
async function bind<T>(start: () => Promise<T>): Promise<T> {
  for (let attempt = 0;; attempt++) {
    try {
      return await start();
    } catch (error) {
      if (
        attempt >= 2 ||
        !/EADDRINUSE|[Aa]ddress already in use/.test(String(error))
      ) throw error;
      console.error(
        "Owned listener bind collision before admission; reallocating:",
        error,
      );
    }
  }
}

async function writeFixtureFiles(
  root: string,
  files: Record<string, string>,
  write: (target: string, data: string) => Promise<void>,
): Promise<void> {
  for (const [name, data] of Object.entries(files)) {
    const target = resolve(root, name);
    const path = relative(root, target);
    if (
      !path || path === ".." || path.startsWith("../") || path.startsWith("/")
    ) {
      throw new Error("File outside fixture root");
    }
    // Check every existing path segment before proceeding to the next one.
    let parent = root;
    for (const part of path.split("/").slice(0, -1)) {
      parent = join(parent, part);
      try {
        if ((await Deno.lstat(parent)).isSymlink) {
          throw new Error("Symlink parent");
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        await Deno.mkdir(parent);
      }
    }
    try {
      if ((await Deno.lstat(target)).isSymlink) {
        throw new Error("Symlink target");
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    await write(target, data);
  }
}

let stopID: string | undefined;
let shutdownFailure: unknown;
try {
  await withResources("browser worker controller", async () => {
    let fixture: Awaited<ReturnType<typeof nativeFixture>> | undefined;
    let remote: Awaited<ReturnType<typeof nativeFixture>> | undefined;
    let client: WsClient | undefined;
    let baseline: Record<string, Json> = {};
    let lease: TestLease | undefined;
    let firstTurn: ReturnType<typeof v1FirstTurnSetup> | undefined;
    let privateHome: string | undefined;
    let profile = "ordinary" as Profile;
    let composer: ReturnType<typeof composerProfile> | undefined;
    let poisoned = false;
    let snapshotLease = false;
    const directories: string[] = [];
    const extraPorts: number[] = [];
    const createdIDs: string[] = [];
    const gates = new Map<string, () => void>();
    const recordOwnership = async () => {
      const record = Deno.env.get("OTK_TEST_CONTROLLER_RECORD");
      if (!record || !fixture) return;
      const owners = [fixture, ...(remote ? [remote] : [])];
      await Deno.writeTextFile(
        record,
        JSON.stringify({
          pids: [
            Deno.pid,
            ...owners.flatMap((
              owner,
            ) => [
              owner.oc.process.pid!,
              ...owner.servers.map((server) => server.process.pid!),
            ]),
          ],
          ports: [
            ...extraPorts,
            ...(transport?.port ? [transport.port] : []),
            ...(heldNative ? [heldNative.port] : []),
            ...owners.flatMap((
              owner,
            ) => [
              owner.fake.port,
              owner.oc.port,
              owner.oc.nativePort,
              ...owner.servers.flatMap((server) =>
                server.port === server.nativePort
                  ? [server.port]
                  : [server.port, server.nativePort]
              ),
            ]),
          ],
          sidecarPort: fixture.servers[0]?.port,
        }),
      );
    };
    let stopped = false;
    let chunkTimeout: number | undefined;
    let transport:
      | ReturnType<typeof transportScenario>
      | Awaited<ReturnType<typeof nativeMessageScenario>>
      | Awaited<ReturnType<typeof nativeComposerScenario>>
      | ReturnType<typeof submitFailureScenario>
      | undefined;
    let submitFailure: ReturnType<typeof submitFailureScenario> | undefined;
    let delayedCatalog:
      | Awaited<ReturnType<typeof delayedNativeRead>>
      | undefined;
    let heldNative: ReturnType<typeof heldNativeLanes> | undefined;
    let contract: Awaited<ReturnType<typeof contractScenario>> | undefined;
    let bootstrap: {
      busy: { id: string };
      blocked: { id: string };
      directory: string;
    } | undefined;
    let operation:
      | { settled: boolean; error?: string; failure?: unknown }
      | undefined;
    let cooling:
      | {
        a: { id: string };
        b: { id: string };
        directory: string;
        awayDirectory: string;
      }
      | undefined;
    let lifecycle: Awaited<ReturnType<typeof transcriptConsumer>> | undefined;
    let secondaryDirectory: string | undefined;
    let discovery: { logStart: number; directories: string[] } | undefined;
    let syntheticV2: SyntheticV2Seed | undefined;
    const subscriptions = new Set<string>();
    const coolingResources = () => {
      if (!cooling || !lifecycle) return null;
      const state = lifecycle.owner.get({
        sidecarId: "consumer",
        sessionID: cooling.a.id,
      })?.state;
      if (!state) return null;
      return {
        temperature: state.temperature,
        messages: state.messageIDs.length,
        messageRecords: Object.keys(state.messagesByID).length,
        replies: state.replyIDs.length,
        replyRecords: Object.keys(state.repliesByID).length,
        content: state.content.messages.length,
        recovering: state.recovering.length,
        pageLoading: state.pageLoading,
        subscribed: subscriptions.has(cooling.a.id),
        readLeases:
          lifecycle.connection.requests.operations(cooling.a.id).filter((
            operation,
          ) =>
            !["succeeded", "failed", "released"].includes(operation.state.phase)
          ).length,
      };
    };
    const resetPrefs = async () => {
      for (const [key, value] of Object.entries(baseline)) {
        const from = client!.frames.length;
        await client!.rpc("prefs.set", { key, value });
        await waitFor(
          () => client!.frames.slice(from).findLast((f) => f.t === "prefs"),
          (f) =>
            f?.t === "prefs" &&
            JSON.stringify(Reflect.get(f.prefs, key)) === JSON.stringify(value),
        );
      }
    };
    const end = async () => {
      if (!lease) throw new Error("No active fixture lease");
      const f = fixture!;
      transport?.release();
      if (composer?.selected) {
        composer.selected.releaseAll();
        await waitFor(() => composer!.selected!.active, (count) => count === 0);
        if (composer.selected.pending || composer.selected.unexpected) {
          throw new Error("Selected provider lease unsettled");
        }
      }
      if (remote) {
        remote.fake.releaseAll();
        await waitFor(() => remote!.fake.active, (count) => count === 0);
        if (remote.fake.pending || remote.fake.unexpected) {
          throw new Error("Remote provider lease unsettled");
        }
      }
      f.fake.releaseAll();
      gates.clear();
      if (snapshotLease) {
        await waitFor(() => f.fake.active, (n) => n === 0);
        if (f.fake.pending || f.fake.unexpected) {
          throw new Error("Snapshot provider lease unsettled");
        }
        // A full-population isolated owner is disposed, never reset for reuse.
        await client!.close();
        await f.stop();
        lease = undefined;
        poisoned = true;
        return;
      }
      const sessions = await f.oc.sessionList<
        { id: string; directory: string; parentID?: string }
      >(
        "/session",
        lease.directory,
      );
      // Enumerate native creations in the owned directory, including UI/fork helpers.
      for (const session of sessions) {
        const row = session as { id: string; directory?: string };
        if (row.directory !== lease.directory) continue;
        await client!.rpc("session.abort", { sessionID: session.id });
        await client!.rpc("permission.auto", {
          sessionID: session.id,
          enabled: false,
        });
      }
      await waitFor(() => f.fake.active, (n) => n === 0);
      if (f.fake.pending || f.fake.unexpected) {
        throw new Error(
          `Provider lease unsettled: queued=${f.fake.pending}, unexpected=${f.fake.unexpected}`,
        );
      }
      const tasks = await client!.rpc<{ id: string }[]>("tasks.list", {
        directory: lease.directory,
      });
      for (const task of tasks) {
        await client!.rpc("tasks.close", { id: task.id });
      }
      const owned = sessions.filter((row) =>
        row.directory === lease!.directory
      );
      const ownedIDs = new Set(owned.map((row) => row.id));
      // Native DELETE recursively retires children. Submit each owned family
      // once, from its root, rather than replaying a stale child enumeration.
      for (const session of owned) {
        if (!session.parentID || !ownedIDs.has(session.parentID)) {
          await f.oc.request(`/session/${session.id}`, {
            method: "DELETE",
            directory: lease.directory,
          });
        }
      }
      const remaining = await f.oc.sessionList<
        { id: string; directory: string }
      >("/session", lease.directory);
      if (remaining.some((row) => row.directory === lease!.directory)) {
        throw new Error("Owned native sessions remain after family retirement");
      }
      await resetPrefs();
      f.fake.requests.length = 0;
      client!.frames.splice(0);
      lease = undefined;
      firstTurn = undefined;
      secondaryDirectory = undefined;
    };
    const terminating = new AbortController();
    const dispatch = async (frame: ControlRequest): Promise<unknown> => {
      if (
        frame.command === "start" &&
        frame.params.profile.startsWith("contract-")
      ) {
        if (contract || fixture) throw new Error("Stack already started");
        if (frame.params.version !== nativeVersion) {
          throw new Error("Project/native version mismatch");
        }
        contract = await contractScenario(frame.params.profile);
        profile = frame.params.profile;
        return contract.info;
      }
      if (
        frame.command === "scenario" &&
        String(frame.params.action).startsWith("render-") &&
        profile !== "contract-messages-render-stability" &&
        !(profile === "messages-render-stability" &&
          frame.params.action === "render-end")
      ) throw new Error("Render controls require the render stability profile");
      if (contract) {
        if (frame.command === "stop") stopped = true;
        return await contract.dispatch(frame);
      }
      const p = frame.params;
      if ("lease" in p && p.lease !== undefined && p.lease !== lease?.lease) {
        throw new Error("Stale or foreign fixture lease");
      }
      if (frame.command !== "start" && !fixture) {
        throw new Error("Stack not started");
      }
      switch (frame.command) {
        case "start": {
          if (fixture) throw new Error("Stack already started");
          if (frame.params.version !== nativeVersion) {
            throw new Error("Project/native version mismatch");
          }
          profile = frame.params.profile;
          if (
            profile.startsWith("composer-") ||
            profile === "delayed-native-read" ||
            profile === "transport-draft-prompt-rejection"
          ) {
            composer = composerProfile(profile);
          }
          let contextOptions: Parameters<typeof nativeFixture>[1];
          if (
            profile === "attention-failed-helper" && nativeVersion === "1.19.3"
          ) {
            contextOptions = {
              env: { OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: "true" },
            };
          }
          if (profile === "menus-default") {
            contextOptions = { config: { default_agent: "plan" } };
          }
          if (profile === "messages-priced") {
            const priced = pricedMessageProvider();
            extraPorts.push(priced.port);
            contextOptions = { config: priced.config };
          }
          if (profile === "messages-context") {
            const provider = Deno.serve({
              hostname: "127.0.0.1",
              port: 0,
              onListen() {},
            }, async (request) => {
              await request.json();
              const chunk = (
                delta: unknown,
                finish_reason: string | null = null,
              ) =>
                `data: ${
                  JSON.stringify({
                    id: "context-reply",
                    object: "chat.completion.chunk",
                    model: "beam-free",
                    choices: [{ index: 0, delta, finish_reason }],
                  })
                }\n\n`;
              return new Response(
                chunk({
                  role: "assistant",
                  content: "Catalog context reply.",
                }) + chunk({}, "stop") +
                  `data: ${
                    JSON.stringify({
                      id: "context-reply",
                      object: "chat.completion.chunk",
                      choices: [],
                      usage: {
                        prompt_tokens: 2400,
                        completion_tokens: 100,
                        total_tokens: 2500,
                      },
                    })
                  }\n\ndata: [DONE]\n\n`,
                { headers: { "Content-Type": "text/event-stream" } },
              );
            });
            resources().defer(
              "context catalog provider",
              () => provider.shutdown(),
            );
            extraPorts.push(provider.addr.port);
            const options = {
              baseURL: `http://127.0.0.1:${provider.addr.port}/v1`,
              apiKey: "fixture",
            };
            contextOptions = {
              config: {
                model: "context-fixture/beam-free",
                provider: {
                  // The built-in opencode provider has public catalog and
                  // credential-dependent rules. Own both fixture providers.
                  "context-fixture": {
                    npm: "@ai-sdk/openai-compatible",
                    options,
                    models: {
                      "beam-free": {
                        name: "Beam Free",
                        limit: { context: 10000, output: 1000 },
                        cost: { input: 0, output: 0 },
                      },
                    },
                  },
                  "context-fixture-other": {
                    npm: "@ai-sdk/openai-compatible",
                    options,
                    models: {
                      "beam-free": {
                        name: "Other catalog model",
                        limit: { context: 20000, output: 1000 },
                      },
                    },
                  },
                },
              },
            };
          }
          fixture = await bind(() =>
            nativeFixture(
              profile === "composer-plan"
                ? { "*": "allow" }
                : profile === "revert-native"
                ? { edit: "allow", read: "allow", bash: "allow" }
                : profile === "sessions-tasks" ||
                    profile === "attention-failed-helper"
                ? { bash: "ask", task: "allow" }
                : profile === "composer-pickers"
                ? { bash: "allow" }
                : profile === "transport-shell"
                ? { bash: "deny" }
                : profile === "messages-tool-states"
                ? { bash: "ask", websearch: "ask" }
                : ([
                    "messages-tools",
                    "messages-files",
                    "messages-forms",
                    "messages-priced",
                  ]
                    .includes(profile))
                ? {
                  bash: "allow",
                  read: "allow",
                  glob: "allow",
                  grep: "allow",
                  external_directory: "allow",
                  webfetch: "allow",
                  skill: "allow",
                }
                : undefined,
              composer ? composer.options : profile === "project-settings"
                ? {
                  prepare: (owner) =>
                    prepareProjectSettings(owner.directory, owner.kind),
                }
                : profile === "sessions-discovery"
                ? { env: { OPENCODE_PRINT_LOGS: "1" } }
                : [
                    "messages-context",
                    "messages-priced",
                    "menus-default",
                    "attention-failed-helper",
                  ]
                    .includes(profile)
                ? contextOptions
                : profile === "messages-tool-states"
                ? { env: { OPENCODE_ENABLE_EXA: "1" } }
                : profile === "messages-native"
                ? { config: { agent: { build: { color: "#6bacff" } } } }
                : profile === "messages-files"
                ? {
                  config: {
                    lsp: {
                      typescript: { disabled: true },
                      deno: { disabled: true },
                      fixture: {
                        command: [
                          Deno.execPath(),
                          "run",
                          fromFileUrl(
                            new URL("./fake-lsp.ts", import.meta.url),
                          ),
                        ],
                        extensions: [".ts"],
                      },
                    },
                  },
                }
                : undefined,
            )
          );
          if (profile === "sessions-discovery") {
            const roots = [
              fixture.oc.directory,
              join(fixture.oc.root, "another-project"),
            ];
            await Deno.mkdir(roots[1]);
            for (const directory of roots) {
              await fixture.oc.session("/session", {
                method: "POST",
                directory,
                body: { title: "Idle discovery" },
              });
            }
            await fixture.oc.restart();
            discovery = { directories: roots, logStart: fixture.oc.log.length };
          }
          if (profile === "provider-hold") {
            const path = join(fixture.oc.root, "config/opencode/opencode.json");
            const input = JSON.parse(await Deno.readTextFile(path));
            const v2 = fixture.oc.kind === "opencode-v2-server";
            const providers = v2 ? input.providers : input.provider;
            providers.fake[v2 ? "settings" : "options"].chunkTimeout = 2000;
            await Deno.writeTextFile(path, JSON.stringify(input));
            await fixture.oc.restart();
            type ProviderConfig = Record<
              string,
              Record<string, Record<string, { chunkTimeout: number }>>
            >;
            const config = v2
              ? (await fixture.oc.request<
                { type: string; path?: string; info: ProviderConfig }[]
              >("/config")).find((entry) =>
                entry.type === "document" && entry.path === path
              )!.info
              : await fixture.oc.request<ProviderConfig>("/config");
            chunkTimeout = config[v2 ? "providers" : "provider"]
              .fake[v2 ? "settings" : "options"].chunkTimeout;
            if (chunkTimeout !== 2000) {
              throw new Error("Native inactivity profile not applied");
            }
          }
          fixture.fake.strict();
          if (
            profile === "v2-synthetic-fresh" ||
            profile === "v2-synthetic-upgrade"
          ) {
            syntheticV2 = await seedSyntheticV2Harness(fixture.oc);
          }
          if (profile === "transport-cooling") {
            const awayDirectory = join(fixture.oc.root, "cooling-away");
            await Deno.mkdir(awayDirectory);
            const git = await new Deno.Command("git", {
              args: ["init", "-b", "master", awayDirectory],
              stdout: "null",
              stderr: "piped",
              signal: AbortSignal.timeout(5000),
            }).output();
            if (!git.success) {
              throw new Error(new TextDecoder().decode(git.stderr));
            }
            await fixture.oc.readyDirectory(awayDirectory);
            directories.push(awayDirectory);
            const a = await fixture.oc.session<{ id: string }>("/session", {
              method: "POST",
              body: { title: "Large session A" },
            });
            const b = await seedBrowserSession(fixture.oc, {
              title: "Small session B",
              messages: [{
                parts: [{ type: "text", text: "Small session text" }],
              }],
            }, awayDirectory);
            fixture.fake.queue({
              chunks: ["OTK_LARGE_SESSION_A_" + "x".repeat(2 * 1024 * 1024)],
              delay: 10,
            });
            await fixture.oc.request(`/session/${a.id}/prompt_async`, {
              method: "POST",
              body: { parts: [{ type: "text", text: "Large reply" }] },
            });
            await waitFor(
              () =>
                fixture!.oc.request<
                  { info: { role: string; time: { completed?: number } } }[]
                >(`/session/${a.id}/message`),
              (rows) =>
                rows.some((row) =>
                  row.info.role === "assistant" && !!row.info.time.completed
                ),
              60_000,
            );
            cooling = { a, b, directory: fixture.oc.directory, awayDirectory };
          }
          if (profile === "transport-bootstrap") {
            // Existing-work visibility needs this fixture's real scalar native
            // authority. Candidate-only unavailable authority has its own units.
            const busy = await fixture.oc.session<
              { id: string; nativeID: string }
            >("/session", {
              method: "POST",
              body: { title: "Already working" },
            });
            fixture.fake.queueHeld({ chunks: ["Working before OTK connects"] });
            await fixture.oc.request(`/session/${busy.id}/prompt_async`, {
              method: "POST",
              body: { parts: [{ type: "text", text: "Keep working" }] },
            });
            await waitFor(
              () => fixture!.fake.requests,
              (requests) =>
                requests.some((request) =>
                  JSON.stringify(request).includes("Keep working")
                ),
            );
            fixture.fake.queue({
              tool: {
                name: "bash",
                input: {
                  command: "pwd",
                  description: "Pending before OTK connects",
                },
              },
            });
            const blocked = await fixture.oc.session<
              { id: string; nativeID: string }
            >("/session", {
              method: "POST",
              body: { title: "Already blocked" },
            });
            await fixture.oc.request(`/session/${blocked.id}/prompt_async`, {
              method: "POST",
              body: {
                parts: [{ type: "text", text: "Ask before running pwd" }],
              },
            });
            await waitFor(
              () => fixture!.oc.request<{ sessionID: string }[]>("/permission"),
              (rows) => rows.some((row) => row.sessionID === blocked.nativeID),
            );
            bootstrap = { busy, blocked, directory: fixture.oc.directory };
          }
          const record = Deno.env.get("OTK_TEST_CONTROLLER_RECORD");
          if (record) {
            await Deno.writeTextFile(
              record,
              JSON.stringify({
                pids: [Deno.pid, fixture.oc.process.pid!],
                ports: [
                  ...extraPorts,
                  fixture.fake.port,
                  fixture.oc.port,
                  fixture.oc.nativePort,
                ],
              }),
            );
          }
          if (profile === "fail-start") {
            throw new Error("Forced controller-start failure");
          }
          if (profile.startsWith("transport-")) {
            transport = transportScenario(fixture.oc, profile);
          }
          if (profile === "composer-native-default") {
            transport = await nativeComposerScenario(fixture.oc);
          }
          if (profile === "delayed-native-read") {
            delayedCatalog = await delayedNativeRead(fixture.oc);
          }
          if (profile === "held-native-lanes") {
            heldNative = heldNativeLanes(fixture.oc);
          }
          if (profile === "composer-request-failure") {
            transport = submitFailure = submitFailureScenario(fixture.oc);
          }
          if (
            [
              "messages-helper-pages",
              "messages-recovery",
              "messages-recovery-retry",
              "messages-render-stability",
              "revert-native",
            ].includes(profile)
          ) {
            transport = await nativeMessageScenario(fixture.oc, profile);
          }
          if (profile === "messages-private-home") {
            privateHome = join(fixture.oc.root, `home-${crypto.randomUUID()}`);
          }
          if (profile === "signing-settings") {
            // A Unix socket cannot use the long, run-labelled native fixture path.
            privateHome = await resources().tempDir("signing-ui-");
          }
          const server = await bind(() =>
            fixture!.sidecar(
              syntheticV2
                ? { harness: { type: "auto" } }
                : heldNative
                ? { harness: { url: heldNative.url, ...heldNative.harness } }
                : delayedCatalog
                ? {
                  harness: {
                    url: delayedCatalog.url,
                    ...delayedCatalog.harness,
                  },
                }
                : transport
                ? {
                  ...(profile === "transport-parked-send"
                    ? { requests: { livenessms: 120000 } }
                    : {}),
                  ...(profile === "transport-cooling"
                    ? { messages: { coolms: 2500, preloadms: 1500 } }
                    : {}),
                  harness: {
                    url: transport.url,
                    ...("harness" in transport ? transport.harness : {}),
                    ...([
                        "transport-enrichment",
                        "transport-page",
                        "transport-deleted-seen",
                        "messages-helper-pages",
                      ]
                        .includes(profile)
                      ? {
                        db: join(fixture!.oc.root, "unreadable.db"),
                        requestms: 90000,
                      }
                      : {}),
                    ...("heartbeatTimeout" in transport &&
                        transport.heartbeatTimeout !== undefined
                      ? { heartbeattimeout: transport.heartbeatTimeout }
                      : {}),
                  },
                }
                : ["messages-cooling", "messages-temperature"].includes(profile)
                ? { messages: { coolms: 2500, preloadms: 1500 } }
                : {},
              {
                stableOrigin: profile !== "ordinary",
                home: privateHome,
                ...(syntheticV2
                  ? {
                    overrideAdapters: false,
                    ...(profile === "v2-synthetic-upgrade"
                      ? {
                        beforeStart(statePath: string) {
                          seedSyntheticUpgradeOtkDb(statePath, {
                            directory: syntheticV2!.projects.alpha.directory,
                            tasks: [
                              {
                                id: "synth-task-a",
                                name: "synth-task-a",
                                sessionID: syntheticV2!.sessions.alphaA.id,
                              },
                              {
                                id: "synth-task-b",
                                name: "synth-task-b",
                                sessionID: syntheticV2!.sessions.alphaB.id,
                              },
                            ],
                            ownerSessionIDs: [
                              syntheticV2!.sessions.alphaA.id,
                              syntheticV2!.sessions.alphaB.id,
                            ],
                          });
                        },
                      }
                      : {}),
                  }
                  : {}),
              },
            )
          );
          if (record) {
            await Deno.writeTextFile(
              record,
              JSON.stringify({
                pids: [Deno.pid, fixture.oc.process.pid!, server.process.pid!],
                sidecarPort: server.port,
                ports: [
                  ...new Set([
                    fixture.fake.port,
                    fixture.oc.port,
                    server.port,
                    server.nativePort,
                    fixture.oc.nativePort,
                  ]),
                ],
              }),
            );
          }
          client = new WsClient(server.url);
          await client.connect(fixture.oc.directory);
          await client.rpc("prefs.set", { key: "theme", value: "otk-dark" });
          baseline = await client.rpc<Record<string, Json>>("prefs.get", {});
          if (cooling) {
            for (const session of [cooling.a, cooling.b]) {
              await client.rpc("tasks.create", {
                directory: session.id === cooling.a.id
                  ? cooling.directory
                  : cooling.awayDirectory,
                name: session.id,
                sessions: [session.id],
              });
            }
            lifecycle = await transcriptConsumer(server.url, {
              now: Date.now,
              set: (run, ms) => setTimeout(run, ms),
              clear: (timer) =>
                clearTimeout(timer as ReturnType<typeof setTimeout>),
            });
            const subscribe = lifecycle.connection.subscribe.bind(
              lifecycle.connection,
            );
            lifecycle.connection.subscribe = (id, enabled) => {
              if (enabled) subscriptions.add(id);
              else subscriptions.delete(id);
              subscribe(id, enabled);
            };
            lifecycle.connection.view({
              directory: cooling.directory,
              crumbs: [],
              rows: [cooling.a.id, cooling.b.id],
            });
            await waitFor(
              () => lifecycle!.index.get("consumer", cooling!.a.id),
              Boolean,
            );
          }
          await recordOwnership();
          return {
            root: fixture.oc.root,
            url: server.url,
            statePath: server.statePath,
            nativeUrl: fixture.oc.url,
            binary: nativeBinary,
            version: nativeVersion,
            pids: [Deno.pid, fixture.oc.process.pid!, server.process.pid!],
            ports: [
              ...new Set([
                ...extraPorts,
                fixture.fake.port,
                fixture.oc.port,
                server.port,
                server.nativePort,
                fixture.oc.nativePort,
              ]),
            ],
          };
        }
        case "beginTest": {
          if (lease || poisoned) throw new Error("Worker lease not clean");
          await resetPrefs();
          if (syntheticV2) {
            snapshotLease = true;
            lease = {
              lease: crypto.randomUUID(),
              directory: syntheticV2.projects.alpha.directory,
              baseline,
            };
            return lease;
          }
          if (
            profile === "sessions-discovery" || profile === "project-settings"
          ) {
            // Discovery observes the restarted native root. Project settings
            // uses the same root whose inputs were prepared before native start.
            lease = {
              lease: crypto.randomUUID(),
              directory: fixture!.oc.directory,
              baseline,
            };
            return lease;
          }
          const directory = join(
            fixture!.oc.root,
            `project-${
              frame.params.identity.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 80)
            }-${crypto.randomUUID()}`,
          );
          await Deno.mkdir(directory);
          const git = await new Deno.Command("git", {
            args: ["init", "-b", "master", directory],
            stdout: "null",
            stderr: "piped",
            signal: AbortSignal.timeout(5000),
          }).output();
          if (!git.success) {
            throw new Error(new TextDecoder().decode(git.stderr));
          }
          await Deno.writeTextFile(
            join(directory, "README.md"),
            `# ${frame.params.identity}\n`,
          );
          if (nativeVersion.startsWith("1.")) {
            await seedProviderPackages(join(directory, ".opencode"));
          }
          await composer?.prepare(directory);
          if (profile === "messages-forms") {
            const files = {
              "src/AGENTS.md":
                "# Fixture instructions\nRead the fixture only.\n",
              "src/probe.txt": "first\notk_marker\nthird\n",
              ".opencode/skills/otk-fixture/SKILL.md":
                "---\nname: otk-fixture\ndescription: OTK rendering fixture\n---\nRead only this fixture.\n",
              ".opencode/tools/echo_fixture.ts":
                "export default {description:'Local generic output fixture',args:{},async execute(){return Array.from({length:15},(_,i)=>'Generic line '+(i+1)).join('\\n')}};",
              ...(nativeVersion.startsWith("2.")
                ? {
                  ".opencode/plugins/echo_fixture.js":
                    "export default {id:'otk.echo-fixture',async setup(ctx){await ctx.tool.transform(editor=>editor.add({name:'echo_fixture',options:{codemode:false},description:'Local generic output fixture',input:{type:'object',properties:{},additionalProperties:false},async execute(){return {content:Array.from({length:15},(_,i)=>'Generic line '+(i+1)).join('\\n')}}}))}};",
                }
                : {}),
            };
            for (const [path, source] of Object.entries(files)) {
              const target = join(directory, path);
              await Deno.mkdir(join(target, ".."), { recursive: true });
              await Deno.writeTextFile(target, source);
            }
          }
          const { oc, fake } = fixture!;
          if (oc.kind === "opencode-v1") {
            // The held-page witness intentionally reaches native cold.
            const deferred = profile === "transport-page";
            await oc.readyDirectory(directory, deferred ? "deferred" : "warm");
            const setup = v1FirstTurnSetup(oc, fake, directory, deferred);
            await setup("beginTest");
            firstTurn = setup;
          } else {
            await oc.readyDirectory(directory);
          }
          directories.push(directory);
          lease = { lease: crypto.randomUUID(), directory, baseline };
          return lease;
        }
        case "endTest":
          try {
            await end();
          } catch (error) {
            poisoned = true;
            throw error;
          }
          return null;
        case "queueScript": {
          if (
            frame.params.streamError && profile !== "messages-render-stability"
          ) {
            throw new Error(
              "Provider stream failure requires the render stability profile",
            );
          }
          if (
            frame.params.failHelper && profile !== "attention-failed-helper"
          ) {
            throw new Error(
              "Provider rejection requires the failed-helper profile",
            );
          }
          if (
            (frame.params.delay ?? 0) > 2000 &&
            !["composer-long-command", "revert-native"].includes(profile)
          ) {
            throw new Error(
              "Long cadence requires an explicit long-duration profile",
            );
          }
          const provider = frame.params.target === "remote"
            ? remote?.fake
            : frame.params.target === "selected"
            ? composer?.selected
            : fixture!.fake;
          if (!provider) throw new Error("Provider target not acquired");
          if (firstTurn && !frame.params.target) await firstTurn("queueScript");
          const id = crypto.randomUUID();
          const script = {
            chunks: frame.params.chunks,
            ...(frame.params.failure ? { failure: frame.params.failure } : {}),
            ...(frame.params.streamError
              ? { streamError: frame.params.streamError }
              : {}),
            ...(frame.params.failHelper
              ? {
                forPrompt: "Run the provider error fixture",
                failure: { status: 403, message: "Scripted helper refused" },
              }
              : {}),
            ...(frame.params.reasoning
              ? { reasoning: frame.params.reasoning }
              : {}),
            ...(frame.params.delay === undefined
              ? {}
              : { delay: frame.params.delay }),
            ...(frame.params.tool ? { tool: frame.params.tool } : {}),
          };
          if (
            frame.params.gate === "held" || frame.params.gate === "held-start"
          ) {
            const gate = frame.params.gate === "held"
              ? provider.queueHeld(script)
              : provider.queueHeldStart(script);
            gates.set(id, () => {
              gate.release();
              gates.delete(id);
            });
          } else if (frame.params.gate === "stepped") {
            const gate = provider.queueStepped(script);
            gates.set(id, () => gate.next());
          } else provider.queue(script);
          return { gate: id };
        }
        case "releaseGate": {
          const release = gates.get(frame.params.gate);
          if (!release) throw new Error("Unknown provider gate");
          release();
          return null;
        }
        case "observe":
          return {
            requests: fixture!.fake.requests,
            discovery: discovery
              ? {
                directories: discovery.directories,
                creations: fixture!.oc.log.slice(discovery.logStart).split("\n")
                  .filter((line) => line.includes("creating instance")),
              }
              : null,
            selectedRequests: composer?.selected?.requests ?? [],
            mcpRequests: composer?.mcp?.requests ?? [],
            transport: heldNative?.observe() ?? delayedCatalog?.observe() ??
              transport?.observe() ?? null,
            bootstrap: bootstrap ?? null,
            operation: operation ?? null,
            cooling: cooling ?? null,
            coolingResources: coolingResources(),
            coolingSourceLoaded: cooling &&
                lifecycle?.owner.get({
                  sidecarId: "consumer",
                  sessionID: cooling.a.id,
                })?.state.content.messages.some((message) =>
                  message.parts.some((part) =>
                    part.kind === "text" &&
                    part.blocks.some((block) =>
                      block.b === "paragraph" && block.inline.some((inline) =>
                        inline.i === "text" && inline.text.length >= 2097152
                      )
                    )
                  )
                ) || false,
            frames: client!.frames,
            entries: createdIDs.map((id) => client!.entry(id)),
            chunkTimeout: chunkTimeout ?? null,
            active: fixture!.fake.active,
            pending: fixture!.fake.pending,
            unexpected: fixture!.fake.unexpected,
            directories,
            syntheticV2: syntheticV2 ?? null,
            browserOperationErrors: browserOperationErrorLines(
              fixture!.servers.map((s) => s.log),
            ),
            nativeLog: fixture!.oc.log.slice(-65536),
            sidecarLogs: fixture!.servers.map((s) => s.log.slice(-65536)),
          };
        case "nativeRequest": {
          const params = frame.params;
          if (params.path === "/config/providers") {
            const catalog = fixture!.oc.modelCatalog;
            if (
              profile !== "messages-context" || !catalog || params.target ||
              params.project || params.body !== undefined
            ) throw new Error("Catalog companion read outside context fixture");
            const { url } = await catalog.call(fixture!.oc);
            const endpoint = new URL(params.path, url);
            endpoint.searchParams.set("directory", lease!.directory);
            const response = await fetch(endpoint, {
              redirect: "error",
              signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok) {
              throw new Error(`Native catalog returned ${response.status}`);
            }
            return await response.json();
          }
          if (
            (params.path.startsWith("/experimental/job?") ||
              params.path === "/shell") &&
            (profile !== "attention-orphaned-jobs" || params.target ||
              params.project)
          ) {
            throw new Error(
              "Job and shell inventories belong to the isolated orphan-job scenario",
            );
          }
          if (params.target === "remote") {
            if (profile !== "composer-history" || !remote || params.project) {
              throw new Error(
                "Remote native target outside history composition",
              );
            }
            if (
              params.path === "/session" && params.method === "POST" &&
              params.body && typeof params.body === "object" &&
              "messages" in params.body
            ) {
              return await seedBrowserSession(
                remote.oc,
                params.body as Record<string, unknown>,
                remote.oc.directory,
              );
            }
            return await remote.oc.request(params.path, {
              method: params.method,
              body: params.body,
              directory: remote.oc.directory,
            });
          }
          if (params.project && profile === "ordinary") {
            throw new Error("Multiple projects require isolated profile");
          }
          if (params.project === "secondary" && !secondaryDirectory) {
            secondaryDirectory = join(lease!.directory, "second-project");
            await Deno.mkdir(secondaryDirectory);
            const git = await new Deno.Command("git", {
              args: ["init", "-b", "master", secondaryDirectory],
              stdout: "null",
              stderr: "piped",
              signal: AbortSignal.timeout(5000),
            }).output();
            if (!git.success) {
              throw new Error(new TextDecoder().decode(git.stderr));
            }
            if (nativeVersion.startsWith("1.")) {
              await seedProviderPackages(join(secondaryDirectory, ".opencode"));
            }
            await fixture!.oc.readyDirectory(secondaryDirectory);
            directories.push(secondaryDirectory);
          }
          const options = {
            method: params.method,
            body: params.body,
            directory: params.project === "secondary"
              ? secondaryDirectory!
              : lease!.directory,
          };
          if (params.path === "/session" && params.method === "POST") {
            if (
              params.body && typeof params.body === "object" &&
              "messages" in params.body
            ) {
              const session = await seedBrowserSession(
                fixture!.oc,
                params.body as Record<string, unknown>,
                options.directory,
              );
              createdIDs.push(session.id);
              return session;
            }
            const session = await fixture!.oc.session<{ id: string }>(
              "/session",
              {
                ...options,
                method: "POST",
              },
            );
            createdIDs.push(session.id);
            return session;
          }
          return await fixture!.oc.request(params.path, options);
        }
        case "productRpc":
          return await client!.rpc(frame.params.method, frame.params.params);
        case "auxiliary": {
          if (profile === "ordinary") {
            throw new Error("Auxiliary server requires isolated profile");
          }
          const kind = frame.params.kind;
          let session: unknown;
          if (kind === "remote-password" || kind === "remote-open") {
            if (remote) throw new Error("Remote server already acquired");
            const logs = Deno.env.get("OTK_TEST_LOG_ROOT");
            const path = join(fixture!.oc.root, "remote-logs");
            await Deno.mkdir(path);
            Deno.env.set("OTK_TEST_LOG_ROOT", path);
            try {
              remote = await nativeFixture();
            } finally {
              if (logs) Deno.env.set("OTK_TEST_LOG_ROOT", logs);
              else Deno.env.delete("OTK_TEST_LOG_ROOT");
            }
            remote.fake.strict();
            session = await remote.oc.session("/session", {
              method: "POST",
              body: { title: "Second host" },
            });
          }
          const owner = kind === "remote-password" || kind === "remote-open"
            ? remote!
            : fixture!;
          const server = await owner.sidecar({
            server: { origins: [fixture!.servers[0].url] },
            auth: kind === "password" || kind === "remote-password"
              ? {
                type: "password",
                username: "tester",
                password: "secret",
                secretkey: "01234567890123456789012345678901",
              }
              : kind === "remote-open" || kind === "history-sibling"
              ? { type: "none" }
              : { type: "" },
          });
          await recordOwnership();
          return { url: server.url, session };
        }
        case "writeProjectFiles":
          await writeFixtureFiles(
            lease!.directory,
            frame.params.files,
            Deno.writeTextFile,
          );
          return null;
        case "writeHomeFiles":
          if (!privateHome || !lease) {
            throw new Error("Fixture has no private HOME");
          }
          await writeFixtureFiles(
            privateHome,
            frame.params.files,
            (target, data) => Deno.writeFile(target, decodeBase64(data)),
          );
          return { home: privateHome };
        case "restart":
          if (profile === "ordinary") {
            throw new Error("Restart requires isolated profile");
          }
          if (frame.params.target === "native") await fixture!.oc.restart();
          else {
            const server = fixture!.servers.at(-1)!;
            await client!.close();
            await server.restart(async () => {
              // Prove missed terminal data, not future chunks after reconnect.
              if (profile !== "transport-restart") return;
              fixture!.fake.releaseAll();
              gates.clear();
              await waitFor(() => fixture!.fake.active, (count) => count === 0);
              const sessions = await fixture!.oc.sessionList<
                { id: string; nativeID: string }
              >("/session", lease!.directory);
              for (const session of sessions) {
                await waitFor(
                  () =>
                    fixture!.oc.request<
                      { info: { role: string; time: { completed?: number } } }[]
                    >(`/session/${session.id}/message`, {
                      directory: lease!.directory,
                    }),
                  (rows) =>
                    rows.some((row) =>
                      row.info.role === "assistant" &&
                      row.info.time.completed !== undefined
                    ),
                );
              }
            });
            client = new WsClient(server.url);
            await client.connect(fixture!.oc.directory);
            await recordOwnership();
          }
          return null;
        case "scenario": {
          if (
            frame.params.action === "render-end" &&
            profile === "messages-render-stability"
          ) {
            if (!transport) throw new Error("Missing native render transport");
            transport.control("freeze", frame.params.target);
            return null;
          }
          if (
            frame.params.target === "native-inventory" ||
            frame.params.target === "native-digest"
          ) {
            const { action, target, sessionID } = frame.params;
            if (!heldNative || (action !== "hold" && action !== "release")) {
              throw new Error("Expected the isolated native-lane fixture");
            }
            if (action === "hold") heldNative.arm(target, sessionID);
            else heldNative.release();
            return null;
          }
          if (
            frame.params.target === "delayed-native-read" ||
            frame.params.target === "delayed-native-agents"
          ) {
            const { action } = frame.params;
            if (
              !delayedCatalog ||
              (action !== "hold" && action !== "release" && action !== "fail" &&
                action !== "succeed")
            ) throw new Error("Expected delayed native catalog fixture");
            delayedCatalog.control(
              action,
              frame.params.target === "delayed-native-read"
                ? "models"
                : "agents",
            );
            return null;
          }
          if (frame.params.target === "model-catalog") {
            const native = fixture?.oc;
            const { action } = frame.params;
            if (
              profile !== "composer-pickers" || !lease ||
              !native?.holdModelCatalog ||
              (action !== "hold" && action !== "release")
            ) throw new Error("Expected the isolated model catalog fixture");
            native.holdModelCatalog(action === "hold");
            if (action === "hold") {
              // The stdio control loop must stay available to release the hold.
              const refresh = client!.rpc("catalogs.refresh", {
                directory: lease.directory,
                kinds: ["models"],
              });
              resources().defer("held catalog refresh", async () => {
                native.holdModelCatalog(false);
                await refresh;
              });
              void refresh.catch(() => {});
            }
            return null;
          }
          if (frame.params.action === "seed-orphaned-job") {
            if (
              profile !== "attention-orphaned-jobs" || !lease ||
              fixture!.oc.kind !== "opencode-v2-server" ||
              !frame.params.sessionID
            ) {
              throw new Error(
                "Expected the isolated native orphan-job scenario",
              );
            }
            const sessionID = frame.params.sessionID.replace(/^opcv2-/, "");
            const { nativeID: childID } = await fixture!.oc.session<
              { id: string }
            >(
              "/session",
              {
                method: "POST",
                body: { title: "Orphaned native job", parentID: sessionID },
                directory: lease.directory,
              },
            );
            createdIDs.push(browserSessionID(childID));
            const native = new DatabaseSync(fixture!.oc.db);
            try {
              const parent = native.prepare(
                "SELECT directory FROM session_v2 WHERE id=?",
              ).get(sessionID);
              if (parent?.directory !== lease.directory) {
                throw new Error("Foreign orphan-job parent");
              }
              // Reproduce a leftover durable record in the disposable stock DB,
              // not a live executor entry, an inbox item, or an OTK publication.
              const notification = `msg_${
                crypto.randomUUID().replaceAll("-", "")
              }`;
              const created = Date.now() - 60_000;
              native.prepare(
                `INSERT INTO job(notification_id,id,session_id,child_session_id,kind,title,status,recovery,time_created,time_updated)
                VALUES(?,?,?,?,'subagent','Orphaned native job','running',?,?,?)`,
              )
                .run(
                  notification,
                  childID,
                  sessionID,
                  childID,
                  JSON.stringify({
                    kind: "subagent",
                    parentSessionID: sessionID,
                    childSessionID: childID,
                    agent: "explore",
                    description: "Orphaned native job",
                  }),
                  created,
                  created,
                );
            } finally {
              native.close();
            }
            return { childID };
          }
          if (
            profile === "composer-request-failure" &&
            frame.params.action === "fail"
          ) {
            submitFailure!.control("fail");
            return null;
          }
          if (profile === "isolated" && frame.params.action === "succeed") {
            console.debug("fixture diagnostic debug");
            console.log("fixture diagnostic log");
            console.info("fixture diagnostic info");
            return null;
          }
          if (
            frame.params.action === "fail" &&
            ["composer-commands", "composer-shell-failure"].includes(profile)
          ) {
            if (operation || !frame.params.sessionID) {
              throw new Error(
                "Composer diagnostic requires one captured session",
              );
            }
            const result = operation = { settled: false } as {
              settled: boolean;
              error?: string;
              failure?: unknown;
            };
            const sessionID = browserSessionID(frame.params.sessionID);
            const pending = profile === "composer-commands"
              ? client!.rpc("session.command", {
                sessionID,
                command: "missing-otk-command",
                arguments: "",
              }, "composer")
              : client!.rpc("session.shell", {
                sessionID,
                // V2 shell has no agent selection field. Reject invalid input
                // before dispatch rather than fabricate a deferred native error.
                command: nativeVersion.startsWith("2.")
                  ? ""
                  : "echo should-not-run",
                agent: "missing-otk-agent",
              }, "composer");
            // Match the original independent-client fault injection. Keeping the
            // controller responsive lets the browser observe the deferred error
            // rather than serializing all inspection behind its native receipt.
            void pending.then(() => {
              result.settled = true;
            }, (error) => {
              result.settled = true;
              result.error = String(error);
              if (error && typeof error === "object" && "failure" in error) {
                result.failure = error.failure;
              }
            });
            return null;
          }
          if (!transport) throw new Error("No native transport scenario");
          if (frame.params.action === "disconnect") {
            if (
              !["transport-reconnect", "transport-parked-send"].includes(
                profile,
              ) ||
              !("disconnect" in transport)
            ) {
              throw new Error("Controlled disconnect requires its own profile");
            }
            transport.disconnect();
            return null;
          }
          if (
            profile === "transport-cooling" && frame.params.action === "hold"
          ) {
            const id = browserSessionID(frame.params.sessionID!);
            if (![cooling!.a.id, cooling!.b.id].includes(id)) {
              throw new Error("Foreign cooling session");
            }
            const target = { sidecarId: "consumer", sessionID: id };
            lifecycle!.owner.setDemand({
              scope: {
                sidecarId: "consumer",
                directory: id === cooling!.a.id
                  ? cooling!.directory
                  : cooling!.awayDirectory,
                taskID: id,
              },
              sessions: [target],
            });
            return null;
          }
          if (
            frame.params.action === "fail" &&
            ["transport-errors-http", "transport-errors-late"].includes(profile)
          ) {
            if (operation) {
              throw new Error("Diagnostic operation already started");
            }
            if (!frame.params.sessionID) {
              throw new Error("Diagnostic session required");
            }
            const result = operation = { settled: false } as {
              settled: boolean;
              error?: string;
            };
            const pending = client!.rpc("session.shell", {
              sessionID: browserSessionID(frame.params.sessionID),
              command: "echo never-forwarded",
              ...(profile === "transport-errors-late"
                ? { agent: "missing-late-http-agent" }
                : {}),
            });
            void pending.then(() => {
              result.settled = true;
            }, (error) => {
              result.settled = true;
              result.error = String(error);
            });
            return null;
          }
          const action = frame.params.action;
          const target = frame.params.target ?? frame.params.sessionID;
          if (action === "replay-assistant-clock") {
            if (!("replayAssistantClock" in transport)) {
              throw new Error("Scenario does not own the assistant clock hold");
            }
            await transport.replayAssistantClock(
              frame.params.sessionID,
              terminating.signal,
            );
            return null;
          }
          if (action === "check-assistant-history") {
            if (!("checkAssistantHistory" in transport)) {
              throw new Error(
                "Scenario does not own the assistant history hold",
              );
            }
            transport.checkAssistantHistory(target);
            return null;
          }
          if (
            action !== "hold" && action !== "release" && action !== "freeze" &&
            action !== "thaw"
          ) throw new Error("Action outside native transport scenario");
          transport.control(action, target);
          return null;
        }
        case "materializeSnapshot": {
          if (profile !== "isolated") {
            throw new Error(
              "Snapshot materialization requires isolated profile",
            );
          }
          // Explicit profile transition, never a dirty-worker reset or DB replacement.
          // Validate the key before stopping any currently owned service.
          const { SessionScale } = await import("./session-scale.ts");
          await SessionScale.template(frame.params.key);
          if (
            fixture!.fake.pending || fixture!.fake.active ||
            fixture!.fake.requests.length
          ) {
            throw new Error(
              "Snapshot requires an unused isolated provider lease",
            );
          }
          await end();
          await client!.close();
          await fixture!.stop();
          fixture = await nativeFixture(undefined, {
            snapshot: frame.params.key,
          });
          fixture.fake.strict();
          const server = await fixture.sidecar();
          client = new WsClient(server.url);
          await client.connect(fixture.oc.directory);
          baseline = await client.rpc<Record<string, Json>>("prefs.get", {});
          lease = {
            lease: crypto.randomUUID(),
            directory: fixture.oc.directory,
            baseline,
          };
          snapshotLease = true;
          const stack = {
            root: fixture.oc.root,
            url: server.url,
            nativeUrl: fixture.oc.url,
            binary: nativeBinary,
            version: nativeVersion,
            pids: [Deno.pid, fixture.oc.process.pid!, server.process.pid!],
            ports: [
              fixture.fake.port,
              fixture.oc.port,
              server.port,
              fixture.oc.nativePort,
            ],
          };
          const record = Deno.env.get("OTK_TEST_CONTROLLER_RECORD");
          if (record) {
            await Deno.writeTextFile(
              record,
              JSON.stringify({
                pids: stack.pids,
                ports: stack.ports,
                sidecarPort: server.port,
              }),
            );
          }
          return { stack, lease };
        }
        case "stop":
          stopped = true;
          return null;
      }
    };
    const reader = Deno.stdin.readable.pipeThrough(new TextDecoderStream())
      .getReader();
    let buffer = "";
    let signalled = false;
    const terminate = () => {
      signalled = true;
      terminating.abort();
      void reader.cancel();
    };
    Deno.addSignalListener("SIGTERM", terminate);
    Deno.addSignalListener("SIGINT", terminate);
    try {
      while (!stopped && !signalled) {
        const read = await reader.read();
        if (read.done) break;
        buffer += read.value;
        if (buffer.length > 2 * 1024 * 1024) {
          throw new Error("Oversized control frame");
        }
        let newline: number;
        while (!stopped && (newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          let id = "invalid";
          let result: ControlResponse;
          try {
            const frame = request(JSON.parse(line));
            id = frame.id;
            if (frame.command === "stop") stopID = id;
            const value = await dispatch(frame);
            if (frame.command === "stop") continue;
            result = { v: 1, id, ok: true, result: (value ?? null) as Json };
          } catch (error) {
            result = { v: 1, id, ok: false, error: details(error) };
            if (!fixture || !client) stopped = true;
          }
          await Deno.stdout.write(
            new TextEncoder().encode(JSON.stringify(result) + "\n"),
          );
        }
      }
    } finally {
      Deno.removeSignalListener("SIGTERM", terminate);
      Deno.removeSignalListener("SIGINT", terminate);
      transport?.release();
      heldNative?.release();
      remote?.fake.releaseAll();
      lifecycle?.stop();
      fixture?.fake.releaseAll();
      // Byte relays must close admission before their upstream endpoint retires.
      if (transport && "stop" in transport) await transport.stop();
      // Independent peer lifetimes must not spend their shutdown grace serially.
      // Their scopes remain owned until every join completes below.
      await Promise.all([client?.close(), remote?.stop(), fixture?.stop()]);
    }
    if (profile === "fail-teardown") {
      throw new Error("Forced controller teardown failure");
    }
  });
} catch (error) {
  shutdownFailure = error;
}
if (stopID) {
  const result: ControlResponse = shutdownFailure
    ? { v: 1, id: stopID, ok: false, error: details(shutdownFailure) }
    : { v: 1, id: stopID, ok: true, result: null };
  await Deno.stdout.write(
    new TextEncoder().encode(JSON.stringify(result) + "\n"),
  );
}
if (shutdownFailure) throw shutdownFailure;
