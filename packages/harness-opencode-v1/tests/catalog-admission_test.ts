// SPDX-License-Identifier: LGPL-3.0-only
import type { AdmissionLease } from "@otk/contract";
import { assertEquals } from "@std/assert";
import { cfg } from "../../../tests/support/config.ts";
import { CatalogExecutor } from "../catalog-executor.ts";
import { v1ReadCodecs } from "../../../core/digest/v1-read-codecs.ts";

Deno.test("held completion clocks do not expose a private worker read", function testClockReadBoundary() {
  assertEquals(Object.hasOwn(v1ReadCodecs, "message.clock"), false);
});

Deno.test("V1 catalog reads wait for the hosted native permit and release it after exchange", async function testHostedCatalogAdmission() {
  const settings = cfg();
  const requested = Promise.withResolvers<string>();
  const grant = Promise.withResolvers<AdmissionLease>();
  let read = false;
  let released = false;
  const executor = new CatalogExecutor(
    {
      ...settings,
      context: {
        admission: {
          acquire({ lane }) {
            requested.resolve(lane);
            return grant.promise;
          },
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

Deno.test("a native clock uses the shared permit and only falls back for unknown facts", async function testClockAdmission() {
  const settings = cfg();
  const calls: string[] = [];
  const executor = new CatalogExecutor(
    {
      ...settings,
      context: {
        admission: {
          acquire({ lane }) {
            calls.push(`acquire:${lane}`);
            return Promise.resolve({
              release() {
                calls.push("release");
              },
            });
          },
        },
      },
    },
    settings.digest,
    1,
    1,
    function readNative(input) {
      calls.push(`http:${new URL(String(input)).pathname}`);
      return Promise.resolve(Response.json({
        info: { id: "missing", sessionID: "s" },
        parts: [{ type: "text", time: { end: 51 } }],
      }));
    },
    function directory() {
      return "/work";
    },
    function readPoint(id, message, directory) {
      calls.push(`native:${id}:${message}:${directory}`);
      return message === "known" ? { lastOutput: null } : undefined;
    },
  );
  function clock(messageID: string) {
    return executor.read("message.clock", {
      sessionID: "opcv1-s",
      messageID,
    }, { owner: "clock", priority: "user" });
  }
  try {
    assertEquals(await clock("known"), { lastOutput: null });
    assertEquals(calls, [
      "acquire:foreground",
      "native:opcv1-s:known:/work",
      "release",
    ]);
    calls.length = 0;
    assertEquals(await clock("missing"), { lastOutput: 51 });
    assertEquals(calls, [
      "acquire:foreground",
      "native:opcv1-s:missing:/work",
      "release",
      "acquire:foreground",
      "http:/session/s/message/missing",
      "release",
    ]);
  } finally {
    await executor.stop();
  }
});
