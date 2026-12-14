// SPDX-License-Identifier: LGPL-3.0-only
import type { AdmissionLease } from "@otk/contract";
import { assertEquals } from "@std/assert";
import { cfg } from "../../../tests/support/config.ts";
import { CatalogExecutor } from "../catalog-executor.ts";

Deno.test("V1 catalog reads wait for the hosted native permit and release it after exchange", async function testHostedCatalogAdmission() {
  const settings = cfg();
  const requested = Promise.withResolvers<string>();
  const grant = Promise.withResolvers<AdmissionLease>();
  let read = false;
  let released = false;
  const executor = new CatalogExecutor(
    {
      ...settings,
      admission: {
        acquire({ lane }) {
          requested.resolve(lane);
          return grant.promise;
        },
      },
    },
    settings.digest,
    1,
    1,
    function readNative(input) {
      assertEquals(new URL(String(input)).pathname, "/agent");
      assertEquals(released, false);
      read = true;
      return Promise.resolve(Response.json([]));
    },
  );
  const release = {
    release() {
      assertEquals(this, release);
      assertEquals(read, true);
      released = true;
    },
  };
  const result = executor.read("catalog.agents", { directory: "/work" }, {
    owner: "test-catalog",
    priority: "user",
  });
  try {
    assertEquals(await Promise.race([requested.promise, result]), "foreground");
    assertEquals(read, false);
    grant.resolve(release);
    assertEquals(await result, []);
    assertEquals(released, true);
  } finally {
    grant.resolve(release);
    await result.catch(function closed() {});
    await executor.stop();
  }
});
