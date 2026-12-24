// SPDX-License-Identifier: LGPL-3.0-only
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import type { Endpoint, Info as Registration } from "@opencode/client/service";
import { join } from "@std/path";
import type { ChildProcess } from "node:child_process";
import {
  opencodeV2SessionID as ids,
  serviceHeaders,
} from "@otk/harness-opencode-v2-server";
import type { FakeLlm } from "./fake-llm.ts";
import { acquire, resources, tempDir } from "./resources.ts";
import { ownedProcess } from "./process.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { FreezeProxy } from "./freeze-proxy.ts";
import type { NativeFixture } from "./native-fixture.ts";
import { nativeListeningURL } from "./native-announcement.ts";
import { announcedEndpoint } from "./bound-endpoint.ts";
import { NativeStartup, NativeStartupFailure } from "./native-startup.ts";

export { writeExistingDatabase as writeNativeFixtureDatabase } from "@otk/store";

/** Stock managed V2 service, private HOME/XDG and test-owned discovery proxy. */
export class OpencodeV2Test implements NativeFixture {
  readonly kind = "opencode-v2-server" as const;
  readonly version = nativeVersion;
  root!: string;
  directory!: string;
  url!: string;
  nativePort!: number;
  db!: string;
  serviceFile!: string;
  registration!: string;
  discoveryEnv!: Record<string, string>;
  api!: OpenCodeClient;
  nativeApi!: OpenCodeClient;
  process!: ChildProcess;
  proxy!: FreezeProxy;
  log = "";
  #env: Record<string, string> = {};
  #logPath = "";
  #hostname: "127.0.0.1" | "0.0.0.0" = "127.0.0.1";
  #endpoint!: Endpoint;
  #stop: () => Promise<void> = () => Promise.resolve();
  static async start(provider: FakeLlm, options: {
    config?: Record<string, unknown>;
    env?: Record<string, string>;
    hostname?: "127.0.0.1" | "0.0.0.0";
    prepare?(fixture: OpencodeV2Test): Promise<void>;
  } = {}): Promise<OpencodeV2Test> {
    if (!nativeVersion.startsWith("2.")) {
      throw new Error(`V2 fixture requires 2.x, selected ${nativeVersion}`);
    }
    return await acquire("V2 native fixture", async () => {
      const test = new OpencodeV2Test();
      test.#hostname = options.hostname ?? "127.0.0.1";
      test.root = await tempDir("oc-v2-");
      test.directory = join(test.root, "project");
      const env: Record<string, string> = {
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        // Isolated fixtures seed configuration explicitly. OTK's file
        // inventory has its own watcher; don't start native subscriptions.
        OPENCODE_FILEWATCHER_DISABLE: "1",
        ...options.env,
      };
      for (
        const [key, name] of Object.entries({
          HOME: "home",
          TMPDIR: "tmp",
          XDG_CONFIG_HOME: "config",
          XDG_DATA_HOME: "data",
          XDG_STATE_HOME: "state",
          XDG_CACHE_HOME: "cache",
        })
      ) {
        env[key] = join(test.root, name);
        await Deno.mkdir(env[key], { recursive: true });
      }
      await Deno.mkdir(test.directory);
      const git = await new Deno.Command("git", {
        args: ["init", "-b", "master", test.directory],
        clearEnv: true,
        env,
        stdout: "null",
        stderr: "piped",
      }).output();
      if (!git.success) throw new Error(new TextDecoder().decode(git.stderr));
      await options.prepare?.(test);
      await Deno.mkdir(join(env.XDG_CONFIG_HOME, "opencode"));
      await Deno.writeTextFile(
        join(env.XDG_CONFIG_HOME, "opencode/opencode.json"),
        JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          model: "fake/scripted",
          providers: {
            fake: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: {
                baseURL: `http://127.0.0.1:${provider.port}/v1`,
                apiKey: "x",
              },
              models: { scripted: { name: "scripted" } },
            },
          },
          permissions: [{ action: "shell", resource: "*", effect: "ask" }],
          ...options.config,
        }),
      );
      test.db = join(env.XDG_DATA_HOME, "opencode/opencode.db");
      test.registration = join(env.XDG_STATE_HOME, "opencode/service.json");
      const logPath = join(
        Deno.env.get("OTK_TEST_LOG_ROOT") ?? test.root,
        "native-v2.log",
      );
      test.#env = env;
      test.#logPath = logPath;
      await test.#start();
      return test;
    });
  }
  async restart(): Promise<void> {
    await this.stop();
    await this.#start();
  }
  async #start(): Promise<void> {
    const env = this.#env, logPath = this.#logPath;
    const startup = new NativeStartup(this.root, this.version, this.directory);
    const record = (bytes: Uint8Array) => {
      const text = new TextDecoder().decode(bytes);
      this.log += text;
      Deno.writeTextFileSync(logPath, text, { append: true });
    };
    try {
      await startup.phase("spawn", "owned V2 subprocess", () => {
        const owner = ownedProcess(nativeBinary, [
          "serve",
          "--service",
          "--hostname",
          this.#hostname,
          "--port",
          "0",
        ], {
          cwd: this.directory,
          env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        this.process = owner.child;
        startup.pid = owner.child.pid;
        this.#stop = resources().defer("V2 native generation", async () => {
          try {
            this.proxy?.retarget();
          } finally {
            await owner.stop();
          }
        });
        this.process.stdout!.on("data", record);
        this.process.stderr!.on("data", record);
        if (!startup.pid) throw new NativeStartupFailure("no child PID");
      });
      const announced = await startup.phase(
        "port",
        "stdout announcement",
        () =>
          announcedEndpoint(
            this.process,
            "stdout",
            (line) => nativeListeningURL(line, this.kind, this.#hostname),
            120_000,
          ),
      );
      const signal = AbortSignal.timeout(30_000);
      // Stock V2 publishes the managed record before it announces. The SDK's
      // discover() probes again with its own budget, so use the record only to
      // authenticate this single health read against our announced listener.
      const { endpoint, registration } = await startup.phase(
        "health",
        "GET /api/info",
        async (observe) => {
          const text = await Deno.readTextFile(this.registration, { signal });
          const registration: Registration = JSON.parse(text);
          if (
            registration?.url !== announced.origin ||
            registration.pid !== startup.pid ||
            (registration.version !== undefined &&
              registration.version !== this.version) ||
            (registration.password !== undefined &&
              typeof registration.password !== "string")
          ) throw new NativeStartupFailure("managed registration mismatch");
          const endpoint = {
            url: registration.url,
            ...(registration.password === undefined ? {} : {
              auth: {
                type: "basic" as const,
                username: "opencode",
                password: registration.password,
              },
            }),
          };
          const response = await observe(endpoint.url + "/api/info", {
            headers: serviceHeaders(endpoint),
            signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
            redirect: "error",
          });
          if (response.status !== 200) {
            await response.body?.cancel();
            throw new NativeStartupFailure("managed API not healthy");
          }
          const info = await response.json();
          if (info?.pid !== startup.pid || info?.version !== this.version) {
            throw new NativeStartupFailure("managed API identity mismatch");
          }
          if (await Deno.readTextFile(this.registration, { signal }) !== text) {
            throw new NativeStartupFailure("managed registration changed");
          }
          return { endpoint, registration };
        },
        signal,
      );
      await this.#readyLocation(startup, endpoint, signal);
      await startup.phase("event", "GET /api/event", async (observe) => {
        const stream = await observe(endpoint.url + "/api/event", {
          headers: serviceHeaders(endpoint),
          signal,
        });
        if (!stream.ok || !stream.body) {
          await stream.body?.cancel();
          throw new NativeStartupFailure("SSE not accepted");
        }
        const reader = stream.body.getReader(), decoder = new TextDecoder();
        try {
          let text = "";
          while (!text.includes('"server.connected"')) {
            const bytes = await reader.read();
            if (bytes.done) {
              throw new NativeStartupFailure("SSE ended before connected");
            }
            text += decoder.decode(bytes.value, { stream: true });
          }
        } finally {
          await reader.cancel();
          reader.releaseLock();
        }
      }, signal);
      await this.#readyCatalogs(startup, endpoint, signal);
      this.#endpoint = endpoint;
      this.nativeApi = this.#privateApi(endpoint);
      const nativePort = Number(announced.port);
      this.nativePort = nativePort;
      this.proxy ??= new FreezeProxy();
      this.proxy.retarget(nativePort);
      this.url = `http://127.0.0.1:${this.proxy.port}`;
      const state = join(this.root, "discovery");
      await Deno.mkdir(join(state, "opencode"), { recursive: true });
      this.serviceFile = join(state, "opencode/service.json");
      // The live managed record is never replaced: its owner monitors custody.
      await Deno.writeTextFile(
        this.serviceFile,
        JSON.stringify({ ...registration, url: this.url }),
        { mode: 0o600 },
      );
      this.discoveryEnv = {
        HOME: env.HOME,
        XDG_STATE_HOME: state,
        XDG_DATA_HOME: env.XDG_DATA_HOME,
      };
      this.api = OpenCode.make({
        baseUrl: this.url,
        headers: serviceHeaders(endpoint),
      });
    } catch (error) {
      await this.stop();
      throw error;
    }
  }
  /** Secondary directories use the same private native admission as the root. */
  async readyDirectory(directory: string): Promise<void> {
    const startup = new NativeStartup(
      this.root,
      this.version,
      directory,
      this.process.pid,
    );
    const signal = AbortSignal.timeout(30_000), endpoint = this.#endpoint;
    await this.#readyLocation(startup, endpoint, signal);
    await this.#readyCatalogs(startup, endpoint, signal);
  }
  #privateApi(endpoint: Endpoint, observe?: typeof fetch) {
    return OpenCode.make({
      baseUrl: endpoint.url,
      headers: serviceHeaders(endpoint),
      fetch: observe,
    });
  }
  #readyLocation(
    startup: NativeStartup,
    endpoint: Endpoint,
    signal: AbortSignal,
  ) {
    return startup.phase("location", "GET /api/location", async (observe) => {
      const location = { directory: startup.directory };
      await this.#privateApi(endpoint, observe).location.get({ location }, {
        signal,
      });
    }, signal);
  }
  async #readyCatalogs(
    startup: NativeStartup,
    endpoint: Endpoint,
    signal: AbortSignal,
  ) {
    const location = { directory: startup.directory };
    await startup.phase(
      "agents",
      "GET /api/agent",
      (observe) =>
        this.#privateApi(endpoint, observe).agent.list({ location }, {
          signal,
        }),
      signal,
    );
    await startup.phase(
      "models",
      "GET /api/model",
      (observe) =>
        this.#privateApi(endpoint, observe).model.list({ location }, {
          signal,
        }),
      signal,
    );
  }
  async createSession(
    title = "V2 fixture session",
  ): Promise<{ id: string; nativeID: string }> {
    const raw = await this.api.session.create({
      title,
      location: { directory: this.directory },
    });
    return { id: ids.encode(raw.id), nativeID: raw.id };
  }
  async prompt(id: string, text: string): Promise<unknown> {
    const sessionID = ids.decode(id);
    await this.api.session.switchModel({
      sessionID,
      model: { providerID: "fake", id: "scripted" },
    });
    return await this.api.session.prompt({ sessionID, text });
  }
  async listSessions(limit = 20): Promise<{ id: string; nativeID: string }[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("Invalid fixture page limit");
    }
    const page = await this.api.session.list({
      directory: this.directory,
      limit,
      order: "desc",
    });
    return page.data.map((row) => ({
      id: ids.encode(row.id),
      nativeID: row.id,
    }));
  }
  readSession(id: string): Promise<unknown> {
    return this.api.session.get({ sessionID: ids.decode(id) });
  }
  readMessages(id: string, limit = 10): Promise<unknown> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("Invalid fixture page limit");
    }
    return this.api.message.list({
      sessionID: ids.decode(id),
      limit,
      order: "desc",
    });
  }
  async listPermissions(
    id: string,
  ): Promise<{ id: string; sessionID: string }[]> {
    return (await this.api.permission.list({ sessionID: ids.decode(id) })).map((
      row,
    ) => ({ id: row.id, sessionID: ids.encode(row.sessionID) }));
  }
  replyPermission(
    id: string,
    requestID: string,
    decision: "once" | "always" | "reject",
    message?: string,
  ): Promise<unknown> {
    return this.api.permission.reply({
      sessionID: ids.decode(id),
      requestID,
      decision,
      ...(message ? { message } : {}),
    });
  }
  stageRevert(id: string, messageID: string, files: boolean): Promise<unknown> {
    return this.api.session.revert.stage({
      sessionID: ids.decode(id),
      messageID,
      files,
    });
  }
  restore(id: string): Promise<unknown> {
    return this.api.session.revert.clear({ sessionID: ids.decode(id) });
  }
  async listForms(id: string): Promise<{ id: string; sessionID: string }[]> {
    return (await this.api.session.form.list({ sessionID: ids.decode(id) }))
      .map((row) => ({
        id: row.id,
        sessionID: row.sessionID === "global"
          ? "global"
          : ids.encode(row.sessionID),
      }));
  }
  answerForm(
    id: string,
    formID: string,
    answer: Record<string, string | number | boolean | string[]>,
  ): Promise<unknown> {
    return this.api.session.form.reply({
      sessionID: ids.decode(id),
      formID,
      answer,
    });
  }
  interrupt(id: string): Promise<unknown> {
    return this.api.session.interrupt({ sessionID: ids.decode(id) });
  }
  async stop(): Promise<void> {
    await this.#stop();
  }
}
