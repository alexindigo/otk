// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { stringify } from "@std/toml";
import {
  createDockerHarness,
  dockerConfig,
  dockerPaths,
  SHIPPED_TEMPLATE,
} from "@otk/containers";
import { hostedFixture } from "../support/hosted-registration.ts";
import { registration } from "@otk/harness-opencode-v2-server";
import { startApplication } from "../../application.ts";
import { config } from "../../core/config/loader.ts";
import { InstanceRegistry } from "../../core/instances.ts";
import { standaloneSignInCommand } from "../../main.ts";
import { dockerPodman } from "../support/opencode-docker.ts";
import { waitFor } from "../support/opencode.ts";
import { resources, tempDir } from "../support/resources.ts";
import { testPublication } from "../support/transcript-publication.ts";

const fakeClaude = `#!/bin/sh
set -eu
case "$*" in
  'auth status')
    if test -f "$HOME/.fixture-claude-stall"; then
      touch "$HOME/.fixture-claude-checking"
      while test -f "$HOME/.fixture-claude-stall"; do sleep 0.1; done
    fi
    if test -e "$HOME/.fixture-claude-signed-in"; then
      printf '%s\\n' '{"loggedIn":true}'
    else
      printf '%s\\n' '{"loggedIn":false}'
      exit 1
    fi
    ;;
  'auth login --claudeai')
    test "$PWD" = "$HOME"
    test -t 0
    test -r /dev/tty
    printf '%s\\n' 'Claude Code sign-in (fixture)' 'Press Enter to finish.'
    read -r unused
    touch "$HOME/.fixture-claude-signed-in"
    printf '%s\\n' 'Sign-in complete.'
    ;;
  '--version') printf '%s\\n' '2.1.323 (fixture)' ;;
  'fixture-unrelated') while :; do sleep 10; done ;;
  *) exec python3 /usr/local/lib/otk/fixture-claude-probe.py ;;
esac
`;

const fakeAgy = `#!/bin/sh
set -eu
token="$GEMINI_HOME/antigravity-cli/antigravity-oauth-token"
test "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = true
test "$AGY_ACP_FORCE_FILE_STORAGE" = 1
case "$*" in
  'usage --json')
    if test -f "$token"; then
      printf '%s\\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}'
    else
      printf '%s\\n' 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.' >&2
      exit 1
    fi
    ;;
  'acp --login')
    test -t 0
    printf '%s\\n' 'Antigravity sign-in (fixture)' 'Press Enter to finish.'
    read -r unused
    mkdir -p "$(dirname "$token")"
    printf '%s\\n' fixture > "$token"
    ;;
  *) exit 2 ;;
esac
`;

// The real SDK sends newline-delimited control requests; no prompt is needed
// to discover the catalog. A model exists only after the fixture signs in.
const fakeClaudeProbe = `import json, pathlib, sys

signed_in = (pathlib.Path.home() / '.fixture-claude-signed-in').exists()
for line in sys.stdin:
    message = json.loads(line)
    assert message['type'] == 'control_request', message['type']
    control = message['request']['subtype']
    reply = {'subtype': 'success', 'request_id': message['request_id']}
    if control == 'initialize':
        reply['response'] = dict(commands=[], agents=[], output_style='default', available_output_styles=[],
            claude_code_version='2.1.323', account={'tokenSource': 'claude.ai' if signed_in else 'none', 'apiProvider': 'firstParty'},
            models=[dict(value='opus', displayName='Fixture Opus', description='Fixture model')] if signed_in else [])
    elif control == 'get_context_usage':
        reply['response'] = {'rawMaxTokens': 1000000}
    elif control != 'set_model':
        raise RuntimeError(control)
    print(json.dumps({'type': 'control_response', 'response': reply}), flush=True)
`;

export async function verifyExternalProvider() {
  assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
  const root = await tempDir("docker-external-provider-");
  const key = `external-${crypto.randomUUID().slice(0, 8)}`;
  const image = `localhost/otk-${key}:test`;
  const container = `otk-oc-${key}`;
  const home = Deno.env.get("HOME")!;
  const project = join(home, "Projects");
  await Deno.mkdir(project, { recursive: true });
  const { claude: _claude, ...template } = SHIPPED_TEMPLATE;
  const settings = join(root, "otk.toml");
  await Deno.writeTextFile(
    settings,
    stringify({
      server: { port: 0 },
      auth: { type: "none" },
      state: { path: join(root, "state") },
    }),
  );
  await Deno.writeTextFile(join(root, "claude"), fakeClaude, { mode: 0o755 });
  await Deno.writeTextFile(join(root, "agy"), fakeAgy, { mode: 0o755 });
  await Deno.writeTextFile(
    join(root, "fixture-claude-probe.py"),
    fakeClaudeProbe,
  );
  await Deno.writeTextFile(
    join(root, "Containerfile"),
    `FROM ${template.image}\nCOPY claude /usr/local/bin/claude\nCOPY agy /usr/local/bin/agy\nCOPY fixture-claude-probe.py /usr/local/lib/otk/fixture-claude-probe.py\n`,
  );
  await dockerPodman("build", "--tag", image, root);
  resources().defer("remove fake Claude image", async () => {
    await dockerPodman("rmi", image);
  });
  const cfg = config({
    defaultsPath: fromFileUrl(
      new URL("../../defaults/otk.toml", import.meta.url),
    ),
    overlayPath: settings,
    env: {},
  });
  const docker = await dockerConfig(
    { ...template, image, mounts: [project], shared: [], readonly: [] },
    key,
    Deno.env.toObject(),
  );
  const otherKey = `${key}-other`;
  const other = await dockerConfig(
    { ...template, image, mounts: [project], shared: [], readonly: [] },
    otherKey,
    Deno.env.toObject(),
  );
  resources().defer("remove fake Claude container", async () => {
    await dockerPodman("rm", "--force", "--ignore", container);
  });
  resources().defer("remove second external tool container", async () => {
    await dockerPodman("rm", "--force", "--ignore", `otk-oc-${otherKey}`);
  });
  function fixtureHarness(instance: typeof docker) {
    return createDockerHarness({
      config: instance,
      statePath: cfg.state.path,
      credentialCommand: standaloneSignInCommand,
      makeInner({ serviceFile }, externalTools, environment) {
        return hostedFixture(
          registration,
          {
            serviceFile,
            harness: cfg.harness,
            messages: cfg.messages,
          },
          { externalTools, environment: () => environment(instance.instance) },
          testPublication(cfg.messages),
        );
      },
    });
  }
  const backend = fixtureHarness(docker);
  const app = await startApplication(
    cfg,
    InstanceRegistry.standalone(backend),
    fromFileUrl(new URL("../../web/dist/", import.meta.url)),
  );
  resources().defer("stop fake Claude harness", () => app.stop());
  const neighbor = fixtureHarness(other);
  const otherApp = await startApplication(
    { ...cfg, state: { ...cfg.state, path: join(root, "other-state") } },
    InstanceRegistry.standalone(neighbor),
    fromFileUrl(new URL("../../web/dist/", import.meta.url)),
  );
  resources().defer("stop second external tool harness", () => otherApp.stop());
  const providers = backend.capabilities.providers!;
  await waitFor(
    async () =>
      (await providers.list({}).catch(() => [])).some((row) =>
        row.id === "claude-agent"
      ),
    Boolean,
    25_000,
  );
  const { url, password } = JSON.parse(
    await Deno.readTextFile(dockerPaths(docker).activeServiceFile),
  );
  async function native(path: string, method = "GET") {
    const response = await fetch(new URL(path, url), {
      method,
      headers: { Authorization: `Basic ${btoa(`opencode:${password}`)}` },
    });
    assert(response.ok, `Native ${method} ${path} returned ${response.status}`);
    return response.status === 204 ? undefined : (await response.json()).data;
  }
  await dockerPodman("exec", "-d", container, "claude", "fixture-unrelated");
  const witness = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/reset" && request.method === "POST") {
        const integration = await native("/api/integration/claude-agent");
        for (const connection of integration.connections) {
          await native(`/api/credential/${connection.id}`, "DELETE");
        }
        await dockerPodman(
          "exec",
          container,
          "sh",
          "-c",
          'rm -f "$HOME/.fixture-claude-signed-in" "$HOME/.otk-antigravity/profile/.gemini/antigravity-cli/antigravity-oauth-token"',
        );
        backend.capabilities.externalTools?.refresh("claude");
        backend.capabilities.externalTools?.refresh("antigravity");
        return new Response("reset");
      }
      if (path === "/catalog") {
        const integration = await native("/api/integration/claude-agent");
        const models = await native("/api/model");
        return Response.json({
          connections: integration.connections.length,
          models: models.filter((model: { providerID: string }) =>
            model.providerID === "claude-agent"
          ).map((
            { id, limit }: { id: string; limit: { context: number } },
          ) => ({ id, context: limit.context })),
        });
      }
      if (path === "/other-tool") {
        const tools = neighbor.capabilities.externalTools!;
        const row = await waitFor(
          () => Promise.resolve(tools.list()[0]),
          (row) => row?.source.state !== "checking",
          10_000,
        );
        return new Response(row?.source.state);
      }
      if (path === "/stall" && request.method === "POST") {
        await dockerPodman(
          "exec",
          container,
          "sh",
          "-c",
          'touch "$HOME/.fixture-claude-stall"',
        );
        backend.capabilities.externalTools!.refresh("claude");
        return new Response("armed");
      }
      if (path === "/unstall" && request.method === "POST") {
        await dockerPodman(
          "exec",
          container,
          "sh",
          "-c",
          'rm -f "$HOME/.fixture-claude-stall"',
        );
        return new Response("released");
      }
      if (path === "/login") {
        const top = await dockerPodman("top", container, "args");
        return new Response(
          /\/usr\/local\/bin\/claude auth login --claudeai/.test(top)
            ? "open"
            : "closed",
        );
      }
      if (path === "/unrelated") {
        const top = await dockerPodman("top", container, "args");
        return new Response(
          top.includes("/usr/local/bin/claude fixture-unrelated")
            ? "running"
            : "missing",
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer(
    "stop fake Claude browser witness",
    () => witness.shutdown(),
  );
  const child = await new Deno.Command("node", {
    args: [
      fromFileUrl(new URL("./external-provider-browser.mjs", import.meta.url)),
      `http://127.0.0.1:${(app.server.addr as Deno.NetAddr).port}`,
      `http://127.0.0.1:${witness.addr.port}`,
    ],
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  assert(child.success, "External provider browser contract failed");
}
