// SPDX-License-Identifier: LGPL-3.0-only
import type { ChildProcess } from "node:child_process";
import { join } from "@std/path";
import type { FakeLlm } from "./fake-llm.ts";
import { acquire, tempDir } from "./resources.ts";
import { ownedProcess } from "./process.ts";
import { FreezeProxy } from "./freeze-proxy.ts";
import { nativeVersion, seedProviderPackages } from "./provider-cache.ts";
import { nativeBinary } from "./native.ts";
import { opencodeV1SessionID } from "@otk/harness-opencode-v1";
import { isSessionID } from "@otk/protocol";
import { nativeListeningURL } from "./native-announcement.ts";
import { announcedEndpoint } from "./bound-endpoint.ts";
import { startModelCatalogNative } from "./model-catalog-native.ts";
import { NativeStartup, NativeStartupFailure } from "./native-startup.ts";
function sessionFixture<T extends { id: string }>(
  raw: T,
): T & { nativeID: string } {
  const parentID = Reflect.get(raw, "parentID");
  return {
    ...raw,
    id: opencodeV1SessionID.encode(raw.id),
    ...(typeof parentID === "string"
      ? { parentID: opencodeV1SessionID.encode(parentID) }
      : {}),
    nativeID: raw.id,
  };
}
export async function waitFor<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeout = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (predicate(value)) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting: ${JSON.stringify(last)}`);
}
type LocationReadiness = "warm" | "deferred";

export class OpencodeTest {
  readonly kind = "opencode-v1" as const;
  readonly version = nativeVersion;
  readonly discoveryEnv: Record<string, string> = {};
  root!: string;
  directory!: string;
  port!: number;
  url!: string;
  /** Private subprocess listener; public traffic uses the readiness-gated port. */
  nativePort!: number;
  get nativeURL(): string {
    return `http://127.0.0.1:${this.nativePort}`;
  }
  db!: string;
  process!: ChildProcess;
  log = "";
  #env: Record<string, string> = {};
  #proxy!: FreezeProxy;
  #logPath = "";
  #catalog?: ReturnType<typeof startModelCatalogNative>;
  #catalogProxy?: FreezeProxy;
  async modelCatalog() {
    this.#catalogProxy ??= new FreezeProxy();
    const catalog = await (this.#catalog ??= this.#startCatalog());
    return { ...catalog, url: `http://127.0.0.1:${this.#catalogProxy.port}` };
  }
  holdModelCatalog(hold: boolean): void {
    if (!this.#catalogProxy) throw new Error("Model companion not started");
    if (hold) this.#catalogProxy.freeze();
    else this.#catalogProxy.thaw();
  }
  async #startCatalog() {
    const catalog = await startModelCatalogNative(
      this.directory,
      this.#env,
      Deno.env.get("OTK_TEST_LOG_ROOT") ?? this.root,
    );
    this.#catalogProxy!.retarget(Number(new URL(catalog.url).port));
    return catalog;
  }
  async #stopCatalog() {
    this.#catalogProxy?.retarget();
    const catalog = this.#catalog;
    this.#catalog = undefined;
    if (catalog) await (await catalog).stop();
  }
  #record(chunk: Uint8Array): void {
    const text = new TextDecoder().decode(chunk);
    this.log += text;
    Deno.writeTextFileSync(this.#logPath, text, { append: true });
  }
  #stop: () => Promise<void> = () => Promise.resolve();
  static async start(
    provider: FakeLlm,
    permission: Record<string, "ask" | "allow" | "deny"> = { bash: "ask" },
    options: {
      prepare?(test: OpencodeTest): Promise<void>;
      env?: Record<string, string>;
      config?: Record<string, unknown>;
      /** Only cache preparation and the deliberate uncached readiness control. */
      packageCache?: false;
      /** Checked immutable native fixture key; copied before any process starts. */
      snapshot?: string;
      providers?: Record<string, {
        fake: FakeLlm;
        name?: string;
        models: Record<string, Record<string, unknown>>;
      }>;
    } = {},
  ): Promise<OpencodeTest> {
    if (!nativeVersion.startsWith("1.")) {
      throw new Error(
        "V1 protocol fixture requires a V1 lane; use the semantic native fixture for shared behavior",
      );
    }
    return await acquire("native fixture", async () => {
      const providers = Object.entries(options.providers ?? {});
      const instances = new Set([provider]);
      for (const [id, entry] of providers) {
        if (id === "fake" || instances.has(entry.fake)) {
          throw new Error(
            "Extra providers need unique IDs and FakeLlm instances",
          );
        }
        instances.add(entry.fake);
      }
      const test = new OpencodeTest();
      const identity = Deno.env.get("OTK_TEST_STACK_ID")?.replace(
        /[^a-zA-Z0-9.-]/g,
        "-",
      ).slice(0, 190);
      const parent = await tempDir(identity ? `oc-${identity}-` : "oc-");
      test.root = options.snapshot ? join(parent, "native") : parent;
      if (options.snapshot) {
        const { SessionScale } = await import("./session-scale.ts");
        await SessionScale.restore(
          await SessionScale.template(options.snapshot),
          test.root,
          parent,
          provider,
        );
      }
      test.#logPath = Deno.env.get("OTK_TEST_LOG_ROOT")
        ? join(Deno.env.get("OTK_TEST_LOG_ROOT")!, "native.log")
        : join(test.root, "process.log");
      Deno.writeTextFileSync(test.#logPath, "", { append: true });
      test.directory = join(test.root, "project");
      if (!options.snapshot) {
        await Deno.mkdir(test.directory);
        const git = await new Deno.Command("git", {
          args: ["init", "-b", "master", test.directory],
          stdout: "null",
          stderr: "piped",
        }).output();
        if (!git.success) throw new Error(new TextDecoder().decode(git.stderr));
        await Deno.writeTextFile(
          join(test.directory, "README.md"),
          "# OTK fixture\n",
        );
      }
      await options.prepare?.(test);
      const env: Record<string, string> = {
        ...Deno.env.toObject(),
        OPENCODE_PURE: "1",
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
        OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
        // Native Git watches are not part of OTK's file inventory. The
        // bundled Parcel backend can hang startup when the test UID runs
        // out of inotify instances, even for a one-file repository.
        OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "1",
        ...options.env,
        TMPDIR: join(test.root, "tmp"),
      };
      await Deno.mkdir(env.TMPDIR, { recursive: !!options.snapshot });
      for (
        const [variable, directory] of Object.entries({
          XDG_CONFIG_HOME: "config",
          XDG_DATA_HOME: "data",
          XDG_STATE_HOME: "state",
          XDG_CACHE_HOME: "cache",
        })
      ) {
        env[variable] = join(test.root, directory);
        await Deno.mkdir(env[variable], { recursive: !!options.snapshot });
      }
      await Deno.mkdir(join(env.XDG_CONFIG_HOME, "opencode"), {
        recursive: !!options.snapshot,
      });
      if (options.packageCache !== false && !options.snapshot) {
        await seedProviderPackages(join(env.XDG_CONFIG_HOME, "opencode"));
        await seedProviderPackages(join(test.directory, ".opencode"));
      }
      await Deno.writeTextFile(
        join(env.XDG_CONFIG_HOME, "opencode/opencode.json"),
        JSON.stringify({
          $schema: "https://opencode.ai/config.json",
          autoupdate: false,
          share: "disabled",
          model: "fake/scripted",
          permission,
          ...options.config,
          provider: {
            ...options.config?.provider as Record<string, unknown>,
            fake: {
              npm: "@ai-sdk/openai-compatible",
              options: {
                baseURL: `http://127.0.0.1:${provider.port}/v1`,
                apiKey: "x",
              },
              models: {
                scripted: { name: "scripted" },
                "gpt-scripted": { name: "gpt-scripted" },
              },
            },
            ...Object.fromEntries(providers.map(([id, entry]) => [id, {
              npm: "@ai-sdk/openai-compatible",
              ...(entry.name ? { name: entry.name } : {}),
              options: {
                baseURL: `http://127.0.0.1:${entry.fake.port}/v1`,
                apiKey: "x",
              },
              models: entry.models,
            }])),
          },
        }),
      );
      test.#proxy = new FreezeProxy();
      test.port = test.#proxy.port;
      test.url = `http://127.0.0.1:${test.port}`;
      test.db = join(env.XDG_DATA_HOME, "opencode/opencode.db");
      test.#env = env;
      await test.#start();
      return test;
    });
  }
  /** OTK-facing session fixture, with the native identity retained explicitly. */
  createSession(
    title = "Fixture session",
  ): Promise<{ id: string; nativeID: string }> {
    return this.session("/session", { method: "POST", body: { title } });
  }
  listSessions(limit = 20): Promise<{ id: string; nativeID: string }[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("Invalid fixture page limit");
    }
    return this.sessionList(`/session?limit=${limit}`);
  }
  readSession(id: string): Promise<unknown> {
    return this.request(`/session/${id}`);
  }
  readMessages(id: string, limit = 10): Promise<unknown> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("Invalid fixture page limit");
    }
    return this.request(`/session/${id}/message?limit=${limit}`);
  }
  async listPermissions(
    id: string,
    directory = this.directory,
  ): Promise<{ id: string; sessionID: string }[]> {
    const rows = await this.request<{ id: string; sessionID: string }[]>(
      "/permission",
      { directory },
    );
    const native = opencodeV1SessionID.decode(id);
    return rows.filter((row) => row.sessionID === native).map((row) => ({
      id: row.id,
      sessionID: id,
    }));
  }
  replyPermission(
    id: string,
    requestID: string,
    decision: "once" | "always" | "reject",
    _message?: string,
  ): Promise<unknown> {
    opencodeV1SessionID.decode(id);
    return this.request(`/permission/${requestID}/reply`, {
      method: "POST",
      body: { reply: decision },
    });
  }
  stageRevert(id: string, messageID: string, files: boolean): Promise<unknown> {
    if (!files) {
      throw new Error("Stock V1 does not support messages-only revert");
    }
    return this.request(`/session/${id}/revert`, {
      method: "POST",
      body: { messageID },
    });
  }
  restore(id: string): Promise<unknown> {
    return this.request(`/session/${id}/unrevert`, { method: "POST" });
  }
  prompt(id: string, text: string): Promise<unknown> {
    return this.request(`/session/${id}/prompt_async`, {
      method: "POST",
      body: {
        parts: [{ type: "text", text }],
        model: { providerID: "fake", modelID: "scripted" },
      },
    });
  }
  interrupt(id: string): Promise<unknown> {
    return this.request(`/session/${id}/abort`, { method: "POST" });
  }
  async session<T extends { id: string }>(
    path: "/session",
    options: { method: string; body?: unknown; directory?: string },
  ): Promise<T & { nativeID: string }> {
    if (options.method !== "POST") {
      throw new Error("Session fixtures require creation");
    }
    return sessionFixture(await this.request<T>(path, options));
  }
  /** OTK-facing metadata collection; use request() when observing native rows. */
  async sessionList<T extends { id: string }>(
    path: string,
    directory?: string,
  ): Promise<(T & { nativeID: string })[]> {
    return (await this.request<T[]>(path, { directory })).map(sessionFixture);
  }
  /** Native reads/seeds keep raw responses. Qualified fixture references decode
   * only in typed session paths and session-create parent inputs. */
  async request<T>(
    path: string,
    options: { method?: string; body?: unknown; directory?: string } = {},
  ): Promise<T> {
    path = path.replace(
      /^\/session\/([^/]+)/,
      (segment, id: string) =>
        isSessionID(id)
          ? `/session/${opencodeV1SessionID.decode(id)}`
          : segment,
    );
    let body = options.body;
    if (path === "/session" && body && typeof body === "object") {
      const parentID = Reflect.get(body, "parentID");
      if (isSessionID(parentID)) {
        body = { ...body, parentID: opencodeV1SessionID.decode(parentID) };
      }
    }
    const url = new URL(this.url + path);
    url.searchParams.set("directory", options.directory || this.directory);
    const response = await fetch(url, {
      method: options.method || "GET",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`${response.status}: ${await response.text()}`);
    }
    return response.status === 204 ? undefined as T : await response.json();
  }
  async restart(): Promise<void> {
    const paired = this.#catalog !== undefined;
    await this.stop();
    if (paired) await this.modelCatalog();
    await this.#start();
  }
  async #start(): Promise<void> {
    const startup = new NativeStartup(this.root, this.version, this.directory);
    try {
      await startup.phase("spawn", "owned V1 subprocess", () => {
        const owner = ownedProcess(nativeBinary, [
          "serve",
          "--hostname",
          "127.0.0.1",
          "--port",
          "0",
        ], {
          cwd: this.directory,
          env: this.#env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        this.process = owner.child;
        this.#stop = owner.stop;
        startup.pid = owner.child.pid;
        this.process.stdout!.on("data", (chunk) => this.#record(chunk));
        this.process.stderr!.on("data", (chunk) => this.#record(chunk));
        if (!startup.pid) throw new NativeStartupFailure("no child PID");
      });
      // Stock native can accept and lose requests before this announcement.
      const endpoint = await startup.phase(
        "port",
        "stdout announcement",
        () =>
          announcedEndpoint(
            this.process,
            "stdout",
            (line) => nativeListeningURL(line, this.kind),
          ),
      );
      this.nativePort = Number(endpoint.port);
      const signal = AbortSignal.timeout(60_000);
      await startup.phase("health", "GET /global/health", async (observe) => {
        const health = await waitFor(
          async () => {
            signal.throwIfAborted();
            const response = await observe(this.nativeURL + "/global/health", {
              signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
            });
            if (!response.ok) {
              await response.body?.cancel();
              return;
            }
            return await response.json();
          },
          (health) => health?.healthy === true,
          60_000,
        );
        if (health.version !== this.version) {
          throw new NativeStartupFailure("unexpected V1 version");
        }
      }, signal);
      await this.#readyDirectory(startup, signal);
      this.#proxy.retarget(this.nativePort);
    } catch (error) {
      const errors: unknown[] = [error];
      try {
        const listeners = await new Deno.Command("ss", {
          args: ["-ltnp"],
          signal: AbortSignal.timeout(5000),
        }).output();
        await Deno.writeTextFile(
          this.#logPath + `.startup-${crypto.randomUUID()}.json`,
          JSON.stringify(
            {
              time: Date.now(),
              nativePort: this.nativePort,
              port: this.port,
              pid: startup.pid,
              error: String(error),
              listenersExit: listeners.code,
              listeners: new TextDecoder().decode(listeners.stdout),
              listenersError: new TextDecoder().decode(listeners.stderr),
            },
            null,
            2,
          ),
        );
      } catch (capture) {
        errors.push(capture);
      } finally {
        await this.stop();
      }
      if (errors.length > 1) {
        throw new AggregateError(
          errors,
          "Native startup and evidence capture failed",
        );
      }
      throw new Error(`${error}\n${this.log}`, { cause: error });
    }
  }
  /** Admit a directory, warming its location unless explicitly deferred. */
  readyDirectory(
    directory: string,
    location?: LocationReadiness,
  ): Promise<void> {
    return this.#readyDirectory(
      new NativeStartup(this.root, this.version, directory, this.process.pid),
      AbortSignal.timeout(15_000),
      location,
    );
  }

  async #readyDirectory(
    startup: NativeStartup,
    signal: AbortSignal,
    location: LocationReadiness = "warm",
  ) {
    const get = async (
      observe: typeof fetch,
      path: string,
    ): Promise<unknown> => {
      const url = new URL(this.nativeURL + path);
      url.searchParams.set("directory", startup.directory);
      const response = await observe(url, { signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw new NativeStartupFailure("request rejected");
      }
      return await response.json();
    };
    if (location === "warm") {
      // The product file inventory joins the same native location graph as a turn.
      await startup.phase("location", "GET /file?path=.", async (observe) => {
        if (!Array.isArray(await get(observe, "/file?path=."))) {
          throw new NativeStartupFailure("invalid file inventory");
        }
      }, signal);
    }
    // The legacy custom-tool owner is independent of the file inventory.
    await startup.phase(
      "tools",
      "GET /experimental/tool/ids",
      async (observe) => {
        const tools = await get(observe, "/experimental/tool/ids");
        if (
          !Array.isArray(tools) || !tools.length ||
          !tools.every((tool) => typeof tool === "string")
        ) throw new NativeStartupFailure("invalid tool registry snapshot");
      },
      signal,
    );
  }
  async stop(): Promise<void> {
    this.#proxy.retarget();
    await Promise.all([this.#stop(), this.#stopCatalog()]);
  }
}
export { OpencodeTest as OpencodeV1Test };
