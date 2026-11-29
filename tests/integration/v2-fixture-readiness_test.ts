// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { nativeKind } from "../support/native.ts";
import { bounded, withResources } from "../support/resources.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import { OpencodeV2Test } from "../support/opencode-v2.ts";
import { nativeStartupPath } from "../support/native-startup.ts";

Deno.test({
  name:
    "OC2R1 native readiness admits only its own listener and demanded catalogs without a manufactured prompt",
  ignore: nativeKind !== "opencode-v2-server",
  fn: () =>
    withResources("V2 readiness", async () => {
      const fake = new FakeLlm(), original = globalThis.fetch;
      const holds = ["/api/info", "/api/location", "/api/agent"].map((
        path,
      ) => ({
        path,
        entered: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
      }));
      const paths: string[] = [];
      let returned = false, root = "", directory = "";
      globalThis.fetch = async (input, init) => {
        const path =
          new URL(input instanceof Request ? input.url : String(input))
            .pathname;
        paths.push(path);
        const response = await original(input, init);
        const hold = holds.find((hold) => hold.path === path);
        if (hold) {
          assertEquals(response.status, 200);
          hold.entered.resolve();
          await hold.release.promise;
        }
        return response;
      };
      const starting = OpencodeV2Test.start(fake, {
        prepare(fixture) {
          ({ root, directory } = fixture);
          return Promise.resolve();
        },
      }).then((fixture) => {
        returned = true;
        return fixture;
      });
      const rows = async () =>
        (await Deno.readTextFile(nativeStartupPath(root)))
          .trim().split("\n").map((line) => JSON.parse(line))
          .filter((row) => row.directory === directory);
      try {
        for (const [i, phase] of ["health", "location", "agents"].entries()) {
          const hold = holds[i];
          await bounded(
            `V2 ${phase} admission`,
            Promise.race([hold.entered.promise, starting]),
            i === 0 ? 120_000 : 30_000,
          );
          assertEquals(
            returned,
            false,
            `${phase} has not admitted the fixture`,
          );
          const observed = await rows();
          assertEquals(observed.at(-1)?.phase, phase);
          assertEquals(observed.at(-1)?.status, "started");
          assertEquals(paths.at(-1), hold.path);
          hold.release.resolve();
        }
        const fixture = await starting;
        assertEquals(paths, [
          "/api/info",
          "/api/location",
          "/api/event",
          "/api/agent",
          "/api/model",
        ]);
        const completed = (await rows()).filter((row) => row.status === "ok");
        assertEquals(completed.map((row) => row.phase), [
          "spawn",
          "port",
          "health",
          "location",
          "event",
          "agents",
          "models",
        ]);
        assert(completed.every((row) =>
          row.pid === fixture.process.pid &&
          row.version === fixture.version && Number.isFinite(row.elapsedMs) &&
          row.elapsedMs >= 0
        ));
        assertEquals(completed[1].detail, "stdout announcement");
        assertEquals(completed[2].detail, "GET /api/info; HTTP 200");
        assert(
          fixture.log.split(/\r?\n/).some((line) =>
            /^server listening on http:\/\/127\.0\.0\.1:\d+$/.test(line)
          ),
        );
        assertEquals(
          (await fixture.api.server.info()).pid,
          fixture.process.pid,
        );
        assert(
          (await fixture.api.model.list({
            location: { directory: fixture.directory },
          })).data.some((model) => model.providerID === "fake"),
        );
        assertEquals(
          fake.requests,
          [],
          "Readiness must not manufacture an LLM prompt",
        );
        await assertRejects(
          () => Deno.stat(fixture.root + "/config/opencode/node_modules"),
          Deno.errors.NotFound,
        );
        await fixture.stop();
      } finally {
        for (const hold of holds) hold.release.resolve();
        globalThis.fetch = original;
        await starting.then((fixture) => fixture.stop(), () => {});
      }
    }),
});
