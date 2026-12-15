// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import type { ContentSession, MessagePage } from "@otk/protocol";
import { start } from "../../main.ts";
import { cfg } from "../support/config.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import { nativeVersion } from "../support/native.ts";
import {
  nativePrompt,
  selectedNative,
  useNativeDiscovery,
} from "../support/native-testing.ts";
import { resources, withResources } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";

Deno.test({
  name:
    "the hosted adapter serves created sessions and message bodies after OTK detaches and reattaches",
  ignore: nativeVersion !== "2.2.6",
  fn: () => withResources("hosted adapter reattach", exerciseHostedAdapter),
});

async function exerciseHostedAdapter() {
  const fake = new FakeLlm();
  const native = await selectedNative(fake);
  await useNativeDiscovery(native);
  const settings = cfg();
  settings.auth.type = "none";
  settings.server.port = 0;
  settings.state.path = join(native.root, "contract-host-state");
  settings.harness.type = native.kind;
  settings.harness.db = native.db;

  async function boot() {
    const app = await start(settings);
    const stop = resources().defer("hosted product", () => app.stop());
    const client = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
    const close = resources().defer("hosted client", () => client.close());
    await client.connect();
    return { client, close, stop };
  }

  const first = await boot();
  const session = await first.client.rpc<ContentSession>("session.create", {
    directory: native.directory,
    title: "Contract-hosted session",
  });
  assert(await native.readSession(session.id));
  assertEquals(session.directory, native.directory);
  await first.close();
  await first.stop();

  fake.queue({ chunks: ["Native service stayed running"] });
  await nativePrompt(native, session.id, "Read this after reattach");

  const second = await boot();
  const page = await second.client.rpc<MessagePage>("session.messages", {
    sessionID: session.id,
  });
  assertEquals(page.session.id, session.id);
  assert(
    page.items.some((row) =>
      row.parts.some((part) =>
        part.kind === "text" &&
        JSON.stringify(part.blocks).includes("Native service stayed running")
      )
    ),
  );
}
