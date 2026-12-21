// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { BootstrapDb, CatalogExecutor } from "@otk/harness-opencode-v1";
import { cfg } from "../support/config.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import { OpencodeTest } from "../support/opencode.ts";
import { resources } from "../support/resources.ts";
import { v1NativeTests } from "../support/native-contract.ts";
const test = v1NativeTests(
  "V1 completion-clock reader and native message response",
  ["tests/integration/v2-transcripts_test.ts#OC2T3"],
);

test("native completion clocks cross only the transient scalar read channel", async function testNativeCompletionClock() {
  const fake = new FakeLlm(), oc = await OpencodeTest.start(fake);
  const settings = cfg();
  settings.harness = { ...settings.harness, url: oc.url, db: oc.db };
  const native = new BootstrapDb(oc.db);
  let executor: CatalogExecutor | undefined;
  try {
    const session = await oc.session<{ id: string; directory: string }>(
      "/session",
      {
        method: "POST",
        body: { title: "Scalar clock" },
      },
    );
    fake.queue({ chunks: ["Exact clock source"] });
    const response = await oc.request<
      {
        info: { id: string };
        parts: {
          type: string;
          time?: { end?: number };
          state?: { time?: { end?: number } };
        }[];
      }
    >(`/session/${session.id}/message`, {
      method: "POST",
      body: {
        parts: [{ type: "text", text: "Clock request" }],
        model: { providerID: "fake", modelID: "scripted" },
      },
    });
    const ends = response.parts.flatMap((part) =>
      part.type === "text" || part.type === "reasoning"
        ? [part.time?.end ?? 0]
        : part.type === "tool"
        ? [part.state?.time?.end ?? 0]
        : []
    ).filter((n) => n > 0);
    assert(ends.length > 0);
    executor = new CatalogExecutor(
      settings,
      { ...settings.digest, cpu: 1 },
      settings.catalogs.concurrency,
      settings.catalogs.statconcurrency,
      function unexpectedNativeRequest() {
        return Promise.reject(
          new Error("A proven native clock should use SQLite"),
        );
      },
      function directory() {
        return session.directory;
      },
      native.messageClock.bind(native),
    );
    const result = await executor.read("message.clock", {
      sessionID: session.id,
      messageID: response.info.id,
    }, { owner: "clock-test", priority: "visible" });
    assertEquals(result, { lastOutput: Math.max(...ends) });
    assertEquals(Object.keys(result), ["lastOutput"]);
    const empty = await executor.read("message.clock", {
      sessionID: session.id,
      messageID: "missing",
    }, { owner: "clock-empty", priority: "visible" });
    assertEquals(empty, { lastOutput: null });
    resources().evidence(
      "scalar clock result",
      () =>
        Deno.writeTextFile(
          join(oc.root, "clock-result.json"),
          JSON.stringify({ result, ends, empty }),
        ),
    );
  } finally {
    await executor?.stop();
    native.close();
    await oc.stop();
    await fake.stop();
  }
});
