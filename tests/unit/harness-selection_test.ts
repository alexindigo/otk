// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { dirname, join } from "@std/path";
import composition from "../fixtures/adapter-composition.json" with {
  type: "json",
};
import {
  selectHarness,
  selectStartupHarness,
} from "../../harness-selection.ts";
import {
  configuredHostKind,
  containerAdapterSettings,
  hostAdapterKinds,
  usedAdapterKinds,
} from "../../main.ts";
import { cfg } from "../support/config.ts";
import { containerAgent } from "../support/container-agent.ts";
import { loadContainerTemplates, SHIPPED_TEMPLATE } from "@otk/containers";

Deno.test("startup selects only enabled host kinds, without probing disabled targets", async function enabledSelection() {
  const root = await Deno.makeTempDir();
  const config = cfg().harness;
  const env = { HOME: root, XDG_STATE_HOME: root };
  const off = { registered: false, fallback: false };
  const onlyV2 = { registered: true, fallback: false };
  try {
    const record = join(root, composition.hostServiceRecord);
    await Deno.mkdir(dirname(record));
    await Deno.writeTextFile(record, "malformed");
    assertEquals(
      await selectHarness({ ...config, type: "auto" }, env, undefined, off),
      undefined,
    );
    assertEquals(
      await selectHarness(
        { ...config, type: hostAdapterKinds.first.kind },
        env,
        undefined,
        onlyV2,
      ),
      undefined,
    );
    await assertRejects(
      () => selectHarness({ ...config, type: "auto" }, env, undefined, onlyV2),
      Error,
      "Malformed",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("upgrade enables used kinds and probes auto only for a used host", async function upgradeSelection() {
  const { first, second } = hostAdapterKinds;
  assertEquals(configuredHostKind(first.runtimeKinds[0]), first.kind);
  assertEquals(configuredHostKind(second.runtimeKinds[0]), second.kind);
  assertEquals(configuredHostKind("auto"), undefined);
  function unexpectedProbe(): Promise<never> {
    return Promise.reject(new Error("No host auto detection expected"));
  }
  function foundSecond() {
    return Promise.resolve(second.kind);
  }
  function noServer() {
    return Promise.resolve(undefined);
  }
  const host = new Set(["host"]);
  const empty = new Set<string>();
  assertEquals(
    await usedAdapterKinds(empty, empty, first.kind, unexpectedProbe),
    empty,
  );
  assertEquals(
    await usedAdapterKinds(host, empty, first.kind, unexpectedProbe),
    new Set([first.kind]),
  );
  assertEquals(
    await usedAdapterKinds(host, empty, "auto", foundSecond),
    new Set([second.kind]),
  );
  assertEquals(
    await usedAdapterKinds(host, empty, "auto", noServer),
    new Set([first.kind, second.kind]),
  );
  assertEquals(
    await usedAdapterKinds(
      new Set(["profile-key"]),
      new Set(["secondary"]),
      "auto",
      unexpectedProbe,
    ),
    new Set(["secondary", second.kind]),
  );
});

Deno.test("a container adapter's settings row comes from its registration", function settingsRow() {
  const { registration } = containerAgent("some-agent");
  assertEquals(containerAdapterSettings(registration), {
    kind: "some-agent",
    label: registration.displayName,
    description: registration.description,
    runtimeKinds: ["some-agent"],
  });
});

Deno.test("auto falls back only for an absent registration; bad registrations never probe V1", async () => {
  const root = await Deno.makeTempDir();
  let probes = 0;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      probes++;
      return new URL(request.url).pathname === "/global/health"
        ? Response.json({ healthy: true, version: "1.19.3" })
        : new Response("<html>V1 SPA</html>");
    },
  );
  const config = {
    ...cfg().harness,
    type: "auto",
    url: `http://127.0.0.1:${server.addr.port}`,
  };
  const env = { HOME: root, XDG_STATE_HOME: root };
  try {
    assertEquals(await selectHarness(config, env), {
      kind: "opencode-v1",
      version: "1.19.3",
    });
    probes = 0;
    await Deno.mkdir(root + "/opencode");
    await Deno.writeTextFile(root + "/opencode/service.json", "malformed");
    await assertRejects(() => selectHarness(config, env), Error, "Malformed");
    assertEquals(probes, 0);
    await assertRejects(
      () => selectHarness({ ...config, type: "wrong" }, env),
      Error,
      "unsupported backend",
    );
  } finally {
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("explicit V1 rejects a V2 URL and explicit V2 reports no managed service", async () => {
  const root = await Deno.makeTempDir();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => Response.json({ version: "2.2.6", pid: 42 }),
  );
  const config = {
    ...cfg().harness,
    type: "opencode-v1",
    url: `http://127.0.0.1:${server.addr.port}`,
  };
  try {
    await assertRejects(
      () => selectHarness(config, { HOME: root }),
      Error,
      "Detected opencode V2",
    );
    await assertRejects(
      () =>
        selectHarness({ ...config, type: "opencode-v2-server" }, {
          HOME: root,
        }),
      Error,
      "No opencode service is running",
    );
  } finally {
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("docker selection bypasses host discovery only for Other enabled with a valid template", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(root + "/opencode");
    await Deno.mkdir(root + "/Projects");
    await Deno.mkdir(root + "/.config/opencode", { recursive: true });
    await Deno.writeTextFile(root + "/opencode/service.json", "malformed");
    const defaults = cfg();
    const harness = {
      ...defaults.harness,
      type: "opencode-v1",
      url: "http://127.0.0.1:1",
    };
    const env = { HOME: root, XDG_STATE_HOME: root };
    const templates = await loadContainerTemplates(env);
    const setting = { container: true, template: SHIPPED_TEMPLATE.name };
    const selected = await selectStartupHarness(
      { ...harness, type: "auto" },
      env,
      templates,
      setting,
    );
    assertEquals(selected.kind, "opencode-in-docker");
    assertEquals(
      (await selectStartupHarness(harness, env, templates, {
        ...setting,
        container: false,
      })).kind,
      "opencode-v1",
    );
    assertEquals(
      await selectStartupHarness(harness, env, templates, {
        ...setting,
        template: "gone",
      }),
      {
        kind: "opencode-v1",
        version: "unknown",
        templateError: 'Container template "gone" not found',
      },
    );
    assertEquals(
      await selectStartupHarness(harness, env, [{
        name: setting.template,
        error: "Invalid TOML syntax",
      }], setting),
      {
        kind: "opencode-v1",
        version: "unknown",
        templateError:
          'Container template "opencode-debian": Invalid TOML syntax',
      },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("explicit V1 retains its offline lifetime for unknown health but not bad credentials", async () => {
  const root = await Deno.makeTempDir();
  let unauthorized = false;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response("unknown health", { status: unauthorized ? 401 : 503 }),
  );
  const config = {
    ...cfg().harness,
    type: "opencode-v1",
    url: `http://127.0.0.1:${server.addr.port}`,
  };
  try {
    assertEquals(await selectHarness(config, { HOME: root }), {
      kind: "opencode-v1",
      version: "unknown",
    });
    unauthorized = true;
    await assertRejects(
      () => selectHarness(config, { HOME: root }),
      Error,
      "401",
    );
    await server.shutdown();
    assertEquals(await selectHarness(config, { HOME: root }), {
      kind: "opencode-v1",
      version: "unknown",
    });
  } finally {
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("auto fallback failures name the missing registration, URL and actual credential source", async () => {
  const root = await Deno.makeTempDir();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response("Unauthorized", { status: 401 }),
  );
  const url = `http://127.0.0.1:${server.addr.port}`;
  const config = { ...cfg().harness, type: "auto", url, password: "" };
  const env = { HOME: root, XDG_STATE_HOME: root };
  try {
    for (const password of ["", "secret-config-password"]) {
      const error = await assertRejects(
        () => selectHarness({ ...config, password }, env),
        Error,
        "401",
      );
      assertStringIncludes(
        error.message,
        `no opencode service registration at ${root}/opencode/service.json`,
      );
      assertStringIncludes(error.message, url);
      assertStringIncludes(
        error.message,
        password
          ? "credentials from config/env"
          : "no credentials were sent (harness.url fallback)",
      );
      assertEquals(error.message.includes("secret-config-password"), false);
    }
    await server.shutdown();
    const error = await assertRejects(() => selectHarness(config, env), Error);
    assertStringIncludes(
      error.message,
      `no opencode service registration at ${root}/opencode/service.json`,
    );
    assertStringIncludes(error.message, url);
    assertStringIncludes(error.message, "unreachable");
    assertStringIncludes(
      error.message,
      "no credentials were sent (harness.url fallback)",
    );
  } finally {
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
  }
});
