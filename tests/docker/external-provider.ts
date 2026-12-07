// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { stringify } from "@std/toml";
import {
  createDockerHarness,
  dockerConfig,
  SHIPPED_TEMPLATE,
} from "@otk/harness-opencode-docker";
import { OpencodeV2ServerAdapter } from "@otk/harness-opencode-v2-server";
import { startApplication } from "../../application.ts";
import { config } from "../../core/config/loader.ts";
import { InstanceRegistry } from "../../core/instances.ts";
import { dockerPodman } from "../support/opencode-docker.ts";
import { waitFor } from "../support/opencode.ts";
import { resources, tempDir } from "../support/resources.ts";
import { testPublication } from "../support/transcript-publication.ts";

const fakeClaude = `#!/bin/sh
set -eu
case "$*" in
  'auth status')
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
  '--version') printf '%s\\n' '2.1.257 (fixture)' ;;
  'fixture-unrelated') while :; do sleep 10; done ;;
  *) exit 2 ;;
esac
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
  await Deno.writeTextFile(
    join(root, "Containerfile"),
    `FROM ${template.image}\nCOPY claude /usr/local/bin/claude\n`,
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
  resources().defer("remove fake Claude container", async () => {
    await dockerPodman("rm", "--force", "--ignore", container);
  });
  const backend = createDockerHarness({
    config: docker,
    statePath: cfg.state.path,
    makeInner({ serviceFile }, claude) {
      return new OpencodeV2ServerAdapter({
        serviceFile,
        claude,
        harness: cfg.harness,
        messages: cfg.messages,
      }, testPublication(cfg.messages));
    },
  });
  const app = await startApplication(
    cfg,
    InstanceRegistry.standalone(backend),
    fromFileUrl(new URL("../../web/dist/", import.meta.url)),
  );
  resources().defer("stop fake Claude harness", () => app.stop());
  const providers = backend.capabilities.providers!;
  await waitFor(
    async () =>
      (await providers.list({}).catch(() => [])).some((row) =>
        row.id === "claude-agent"
      ),
    Boolean,
    25_000,
  );
  await dockerPodman("exec", "-d", container, "claude", "fixture-unrelated");
  const witness = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/reset" && request.method === "POST") {
        await dockerPodman(
          "exec",
          container,
          "sh",
          "-c",
          'rm -f "$HOME/.fixture-claude-signed-in"',
        );
        return new Response("reset");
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
