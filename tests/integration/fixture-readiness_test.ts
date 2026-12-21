// SPDX-License-Identifier: LGPL-3.0-only
import { v1NativeTests } from "../support/native-contract.ts";
const test = v1NativeTests("V1 custom-tool npm dependency readiness", [
  "tests/integration/v2-fixture-readiness_test.ts#OC2R1",
]);
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { FakeLlm } from "../support/fake-llm.ts";
import { OpencodeTest } from "../support/opencode.ts";
import { packageRegistry } from "../support/package-registry.ts";
import { bounded } from "../support/resources.ts";
import { nativeStartupPath } from "../support/native-startup.ts";

test("native V1 admission waits for location inventory before the tool registry", async () => {
  const original = globalThis.fetch, fake = new FakeLlm();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let directory = "", root = "";
  const paths: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.searchParams.get("directory") !== directory) {
      return await original(input, init);
    }
    paths.push(url.pathname);
    const response = await original(input, init);
    if (url.pathname === "/file") {
      assertEquals(url.searchParams.get("path"), ".");
      assertEquals(response.status, 200);
      entered.resolve();
      await release.promise;
    }
    return response;
  };
  let returned = false;
  const started = OpencodeTest.start(fake, {}, {
    prepare(oc) {
      ({ directory, root } = oc);
      return Promise.resolve();
    },
  }).then((oc) => {
    returned = true;
    return oc;
  });
  const rows = async () =>
    (await Deno.readTextFile(nativeStartupPath(root)))
      .trim().split("\n").map((line) => JSON.parse(line))
      .filter((row) => row.directory === directory);
  try {
    await bounded(
      "V1 location",
      Promise.race([entered.promise, started]),
      60_000,
    );
    assertEquals(returned, false);
    assertEquals(paths, ["/file"]);
    assertEquals((await rows()).at(-1)?.status, "started");
    assertEquals((await rows()).at(-1)?.phase, "location");
    release.resolve();
    const fixture = await started;
    const completed = (await rows()).filter((row) => row.status === "ok");
    assertEquals(completed.map((row) => row.phase), [
      "spawn",
      "port",
      "health",
      "location",
      "tools",
    ]);
    assert(completed.every((row) =>
      row.pid === fixture.process.pid &&
      row.version === fixture.version && Number.isFinite(row.elapsedMs) &&
      row.elapsedMs >= 0
    ));
    assertEquals(completed.at(-2)?.detail, "GET /file?path=.; HTTP 200");
    assertEquals(paths, ["/file", "/experimental/tool/ids"]);
    assertEquals(fake.requests, []);
  } finally {
    release.resolve();
    globalThis.fetch = original;
    await started.then(() => {}, () => {});
  }
});

test("native fixture admission joins custom-tool dependency readiness rather than HTTP health", async () => {
  const fetchNative = globalThis.fetch;
  const held = Promise.withResolvers<void>();
  const healthParsed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let released = false, probing = false, returned = false;
  let instance: OpencodeTest | undefined,
    catalog: Promise<string[]> | undefined;
  const registry = await packageRegistry(async () => {
    if (!released) {
      held.resolve();
      await release.promise;
    }
  });
  const fake = new FakeLlm();
  const env: Record<string, string> = {
    npm_config_registry: registry.url,
  };
  // Return health only after the actual tool-registry read is blocked behind
  // controlled native dependency I/O. This fixes the execution ordering without
  // a quiet interval, artificial user message or product testing hook.
  globalThis.fetch = async (input, init) => {
    const response = await fetchNative(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/global/health" && !probing) {
      const json = response.json.bind(response);
      response.json = async () => {
        const body = await json();
        if (body.healthy && !probing) {
          probing = true;
          const target = new URL("/experimental/tool/ids", instance!.nativeURL);
          target.searchParams.set("directory", instance!.directory);
          catalog = fetchNative(target, { signal: AbortSignal.timeout(60_000) })
            .then((response) => response.json());
          await held.promise;
          healthParsed.resolve();
        }
        return body;
      };
    }
    return response;
  };
  const started = OpencodeTest.start(fake, {}, {
    packageCache: false,
    env,
    async prepare(test) {
      instance = test;
      env.npm_config_cache = join(test.root, "npm-cache");
      await Deno.mkdir(join(test.directory, ".opencode/tools"), {
        recursive: true,
      });
      await Deno.writeTextFile(
        join(test.directory, ".opencode/tools/readiness_probe.ts"),
        "export default {description:'Readiness probe',args:{},async execute(){return 'Ready'}};",
      );
    },
  }).then((test) => {
    returned = true;
    return test;
  });
  try {
    await healthParsed.promise;
    // A new task follows all continuations of the just-delivered health body.
    // Remaining dependency work cannot settle because the registry is held.
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(null);
    });
    assertEquals(
      returned,
      false,
      "HTTP health published a fixture whose tool owner was still waiting for dependencies",
    );
    released = true;
    release.resolve();
    const fixture = await started;
    assert((await catalog!).includes("readiness_probe"));
    assertEquals(
      await fixture.request<string[]>("/experimental/tool/ids"),
      await catalog!,
    );
    assertEquals(
      fake.requests,
      [],
      "Readiness must not manufacture an LLM prompt",
    );
    assertEquals(registry.unexpected, []);
    assert(registry.requests.some((path) => path.endsWith(".tgz")));
  } finally {
    released = true;
    release.resolve();
    globalThis.fetch = fetchNative;
    await catalog;
    await started.then((test) => test.stop());
    await fake.stop();
    await registry.shutdown();
  }
});
