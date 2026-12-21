// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../support/transcript-publication.ts";
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { stringify } from "@std/toml";
import {
  createDockerHarness,
  dockerConfig,
  SHIPPED_TEMPLATE,
} from "@otk/containers";
import { hostedFixture } from "../support/hosted-registration.ts";
import { registration } from "@otk/harness-opencode-v2-server";
import { startApplication } from "../../application.ts";
import { InstanceRegistry } from "../../core/instances.ts";
import { config } from "../../core/config/loader.ts";
import { resources, tempDir } from "../support/resources.ts";
import { dockerPodman } from "../support/opencode-docker.ts";
import { waitFor } from "../support/opencode.ts";

export async function verifyProviderRelay() {
  assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
  const root = await tempDir("docker-provider-");
  const home = Deno.env.get("HOME")!;
  const project = join(home, "Projects");
  const shared = join(home, ".config/opencode");
  await Deno.mkdir(project, { recursive: true });
  await Deno.mkdir(shared, { recursive: true });
  const directory = await Deno.makeTempDir({
    dir: project,
    prefix: "provider-fixture-",
  });
  resources().defer(
    "remove provider fixture",
    () => Deno.remove(directory, { recursive: true }),
  );
  const result = await new Deno.Command("ip", {
    args: ["-o", "-4", "addr", "show", "scope", "global"],
  }).output();
  assert(result.success);
  const address = new TextDecoder().decode(result.stdout).match(
    /\binet (10\.\d+\.\d+\.\d+)\//,
  )?.[1];
  assert(address, "Docker qualification needs a private LAN address");
  const hostname = `otk-docker.${address.replaceAll(".", "-")}.nip.io`;
  const fixture = Deno.serve(
    { hostname: address, port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/lan") return new Response("fixture on guest LAN");
      if (url.pathname === "/device") {
        return new Response(
          "Device code fixture",
        );
      }
      const redirect = url.searchParams.get("redirect_uri");
      if (
        url.pathname === "/authorize" &&
        (redirect === `http://127.0.0.1:${callbackPort}/callback` ||
          redirect === `http://localhost:${callbackPort}/callback`)
      ) {
        return Response.redirect(`${redirect}?code=fixture`);
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("stop provider fixture", () => fixture.shutdown());
  const free = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const callbackPort = free.addr.port;
  free.close();
  const origin = `http://${hostname}:${fixture.addr.port}`;
  const plugin = join(directory, "oauth-provider");
  await Deno.mkdir(plugin);
  await Deno.copyFile(
    fromFileUrl(new URL("./oauth-provider.mjs", import.meta.url)),
    join(plugin, "index.js"),
  );
  await Deno.writeTextFile(
    join(plugin, "package.json"),
    JSON.stringify({
      name: "otk-fixture-auth",
      type: "module",
      exports: "./index.js",
    }),
  );
  const web = fromFileUrl(new URL("../../web/dist/", import.meta.url));
  const configs = fromFileUrl(
    new URL("../../defaults/otk.toml", import.meta.url),
  );
  const releases = join(root, "data/otk/releases");
  resources().defer("allow cleanup of the private release cache", async () => {
    try {
      for await (const entry of Deno.readDir(releases)) {
        if (entry.isDirectory) {
          await Deno.chmod(join(releases, entry.name), 0o700);
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  });
  let rawCredentialReads = 0;
  let offered: "browser" | "device" | "key" = "browser";
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ??
      (input instanceof Request ? input.method : "GET");
    if (method === "GET" && url.pathname === "/api/credential") {
      rawCredentialReads++;
    }
    const response = await fetch(input, init);
    if (
      method === "GET" && url.pathname === "/api/integration" && response.ok
    ) {
      const body = await response.json();
      for (const integration of body.data) {
        if (integration.id === "otk-fixture") {
          integration.methods = integration.methods.filter(
            (item: { type: string; id?: string }) =>
              offered === "key" ? item.type === "key" : item.id === offered,
          );
        }
      }
      return Response.json(body);
    }
    if (method !== "GET" || url.pathname !== "/api/mcp" || !response.ok) {
      return response;
    }
    // Deterministic MCP status alongside the real provider integration and OAuth fixture.
    const body = await response.json();
    body.data.push({
      name: "fixture-workspace",
      integrationID: "otk-fixture-mcp",
      status: { status: "needs_auth", error: "Sign-in needed" },
    });
    return Response.json(body);
  };
  const build = async (
    key: string,
    network: "host" | "pasta",
    listenHost: "localhost" | "127.0.0.1",
  ) => {
    const redirectHost = network === "pasta" ? "localhost" : "127.0.0.1";
    const overlay = join(directory, `${key}.json`);
    await Deno.writeTextFile(
      overlay,
      JSON.stringify({
        plugins: [{
          package: plugin,
          options: { origin, port: callbackPort, listenHost, redirectHost },
        }],
      }),
    );
    const settings = join(root, `${key}.toml`);
    await Deno.writeTextFile(
      settings,
      stringify({
        server: { port: 0 },
        auth: { type: "none" },
        state: { path: join(root, key) },
      }),
    );
    const cfg = config({
      defaultsPath: configs,
      overlayPath: settings,
      env: {},
    });
    const docker = await dockerConfig(
      { ...SHIPPED_TEMPLATE, network, opencode_config: overlay },
      key,
      { HOME: home, XDG_DATA_HOME: join(root, "data") },
    );
    resources().defer(`remove provider test container ${key}`, async () => {
      const id = await dockerPodman(
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `label=otk.instance=${key}`,
        "--filter",
        `label=otk.data=${docker.data}`,
      );
      if (id) await dockerPodman("rm", "-f", id);
    });
    const backend = createDockerHarness({
      config: docker,
      statePath: cfg.state.path,
      makeInner: ({ serviceFile }, _tools, environment) =>
        hostedFixture(
          registration,
          { serviceFile, harness: cfg.harness, messages: cfg.messages },
          { environment: () => environment(key) },
          testPublication(cfg.messages),
          undefined,
          () => {},
          fetcher,
        ),
    });
    const app = await startApplication(
      cfg,
      InstanceRegistry.standalone(backend),
      web,
    );
    resources().defer(`stop provider harness ${key}`, () => app.stop());
    const base = `http://127.0.0.1:${(app.server.addr as Deno.NetAddr).port}`;
    const providers = backend.capabilities.providers!;
    // Settings reads the default location. Plugin activation at the project
    // location does not imply that the default location is ready.
    await waitFor(
      async () =>
        (await providers.list({}).catch(() => [])).some((r) =>
          r.id === "otk-fixture-mcp" && r.mcp === true
        ),
      Boolean,
      12_000,
    );
    return { base, app, backend, key };
  };
  const first = await build("oauth-first", "pasta", "localhost");
  const second = await build("oauth-second", "pasta", "127.0.0.1");
  for (const { key } of [first, second]) {
    assertEquals(
      await dockerPodman(
        "exec",
        `otk-oc-${key}`,
        "curl",
        "-fsS",
        `${origin}/lan`,
      ),
      "fixture on guest LAN",
    );
  }
  const host = await build("oauth-host", "host", "127.0.0.1");
  const check = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/method") {
        const method = url.searchParams.get("value");
        if (method !== "browser" && method !== "device" && method !== "key") {
          return new Response(null, { status: 400 });
        }
        offered = method;
        return new Response(null, { status: 204 });
      }
      try {
        const verify = Deno.listen({
          hostname: "127.0.0.1",
          port: callbackPort,
        });
        verify.close();
        return new Response("free");
      } catch {
        return new Response("busy");
      }
    },
  );
  resources().defer("stop callback port witness", () => check.shutdown());
  const output = await new Deno.Command("node", {
    args: [
      fromFileUrl(new URL("./provider-browser.mjs", import.meta.url)),
      first.base,
      second.base,
      host.base,
      `http://127.0.0.1:${check.addr.port}`,
      String(callbackPort),
    ],
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  assert(output.success, "Provider browser contract failed");
  assertEquals(rawCredentialReads, 0, "GET /api/credential is forbidden");
  await host.app.stop();
  await second.app.stop();
  await first.app.stop();
  for (const item of [host, second, first]) {
    assertEquals(
      await dockerPodman(
        "container",
        "inspect",
        "--format",
        "{{.State.Running}}",
        `otk-oc-${item.key}`,
      ),
      "true",
    );
  }
}
