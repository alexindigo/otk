// SPDX-License-Identifier: LGPL-3.0-only
/** Native selection for non-browser consumers; protocol shapes stay at this seam. */
import { hostedFixture, hostedRegistration } from "./hosted-registration.ts";
import { testPublication } from "./transcript-publication.ts";
import type { Harness } from "@otk/harness";
import {
  indexBackground,
  registration as v1Registration,
} from "@otk/harness-opencode-v1";
import { v1ReadCodecs } from "../../core/digest/v1-read-codecs.ts";
import {
  type NativeMessage,
  registration,
  type V2Event,
} from "@otk/harness-opencode-v2-server";
import type { Message } from "@otk/protocol";
import type { DigestBridgeOptions } from "../../core/digest/bridge.ts";
import { v2ReadCodecs } from "../../core/digest/providers.ts";
import { cfg } from "./config.ts";
import { FakeLlm } from "./fake-llm.ts";
import { startNative } from "./native-fixture.ts";
import { OpencodeTest, waitFor } from "./opencode.ts";
import { OpencodeV2Test } from "./opencode-v2.ts";
import {
  acquire,
  bounded,
  resources,
  tempDir,
  withResources,
} from "./resources.ts";
import { scriptedEventEndpoint } from "./scripted-event-endpoint.ts";
import { SidecarTest } from "./sidecar.ts";
import { nativeKind } from "./native.ts";
import { join } from "@std/path";

export type TestNative = OpencodeTest | OpencodeV2Test;

/** Replay authored native events until their real hosted message upserts arrive. */
export function scriptedTranscript(
  sessionID: string,
  events: readonly V2Event[],
  messageIDs: readonly string[],
  history?: { sessionID: string; rows: readonly NativeMessage[] },
): Promise<Message[]> {
  return withResources("scripted native transcript", async function replay() {
    const identity = { version: "2.2.6", pid: 42 };
    const transport = scriptedEventEndpoint(
      "/api/event",
      { type: "server.connected", data: {} },
      function respond(request) {
        const path = new URL(request.url).pathname;
        if (history && path === `/api/session/${history.sessionID}/message`) {
          return Response.json({ data: history.rows.toReversed(), cursor: {} });
        }
        switch (path) {
          case "/api/info":
            return Response.json(identity);
          case "/api/debug/location":
            return Response.json([]);
          case "/api/session/active":
            return Response.json({ data: {} });
          case "/api/shell":
            return Response.json({ data: [] });
        }
      },
    );
    const serviceFile = join(
      await tempDir("scripted-transcript-"),
      "service.json",
    );
    await Deno.writeTextFile(
      serviceFile,
      JSON.stringify({ ...identity, url: transport.url }),
      { mode: 0o600 },
    );
    const { harness, messages } = cfg();
    const { core } = hostedFixture(
      registration,
      { serviceFile, harness, messages },
      {},
      testPublication(messages),
    );
    resources().defer("scripted transcript host", () => core.stop());
    const connected = Promise.withResolvers<void>();
    const published = Promise.withResolvers<void>();
    const remaining = new Set(messageIDs);
    const records: Message[] = [];
    await core.start({
      connection(state) {
        if (state === "connected") connected.resolve();
      },
      indexUpsert() {},
      indexRemove() {},
      indexReset() {},
      bootstrapComplete() {},
      invalidate() {},
      content(id, op) {
        if (id !== sessionID || op.op !== "message.upsert") return;
        records.push(op.message);
        remaining.delete(op.message.id);
        if (!remaining.size) published.resolve();
      },
    });
    await bounded("scripted transcript stream connected", connected.promise);
    core.subscriptions(sessionID, 1);
    for (const event of events) transport.frame(event);
    await bounded("scripted transcript message upserts", published.promise);
    return records.slice();
  });
}

export async function nativeDiscovery(
  native: TestNative,
  url = native.url,
): Promise<Record<string, string>> {
  if (native.kind === "opencode-v1") return {};
  if (url === native.url) return native.discoveryEnv;
  const root = await tempDir("native-transport-discovery-");
  await Deno.mkdir(join(root, "opencode"));
  const registration = JSON.parse(await Deno.readTextFile(native.serviceFile));
  await Deno.writeTextFile(
    join(root, "opencode/service.json"),
    JSON.stringify({ ...registration, url }),
    { mode: 0o600 },
  );
  return { ...native.discoveryEnv, XDG_STATE_HOME: root };
}
export async function useNativeDiscovery(
  native: TestNative,
  url = native.url,
): Promise<void> {
  for (
    const [key, value] of Object.entries(await nativeDiscovery(native, url))
  ) {
    const previous = Deno.env.get(key);
    Deno.env.set(key, value);
    resources().defer(
      `restore native discovery ${key}`,
      () =>
        previous === undefined
          ? Deno.env.delete(key)
          : Deno.env.set(key, previous),
    );
  }
}
export function selectedNative(fake = new FakeLlm(), options?: {
  prepare?(fixture: Pick<TestNative, "root" | "directory">): Promise<void>;
}): Promise<TestNative> {
  if (!options) return startNative(fake) as Promise<TestNative>;
  return nativeKind === "opencode-v2-server"
    ? OpencodeV2Test.start(fake, options)
    : OpencodeTest.start(fake, undefined, options);
}
export function nativeBehavior(options?: Parameters<typeof selectedNative>[1]) {
  return acquire("native behavior stack", async () => {
    const fake = new FakeLlm(), oc = await selectedNative(fake, options);
    const servers: SidecarTest[] = [];
    const stop = resources().defer("behavior peers", async () => {
      await Promise.all([...servers.map((server) => server.stop()), oc.stop()]);
      await fake.stop();
    });
    return {
      fake,
      oc,
      stop,
      servers,
      async sidecar(overrides: Parameters<typeof SidecarTest.start>[1] = {}) {
        const server = await SidecarTest.start(oc, overrides);
        servers.push(server);
        return server;
      },
    };
  });
}
export function nativeDigest(
  native: TestNative,
  withReader = false,
): Pick<DigestBridgeOptions, "provider" | "native" | "reads" | "background"> {
  const settings = cfg();
  const config = {
    ...settings,
    harness: { ...settings.harness, url: native.url, db: native.db },
  };
  return native.kind === "opencode-v2-server"
    ? {
      provider: native.kind,
      reads: v2ReadCodecs,
      native: {
        serviceFile: native.serviceFile,
        db: native.db,
        requestms: settings.harness.requestms,
        attachments: settings.attachments,
      },
    }
    : {
      provider: native.kind,
      reads: v1ReadCodecs,
      native: config,
      ...(withReader && { background: indexBackground(config) }),
    };
}
export function nativeHarness(native: TestNative): Harness {
  const settings = cfg();
  return native.kind === "opencode-v2-server"
    ? hostedFixture(
      registration,
      {
        serviceFile: native.serviceFile,
        harness: settings.harness,
        messages: settings.messages,
      },
      {},
      testPublication(settings.messages),
    )
    : hostedRegistration(
      v1Registration({
        ...settings,
        harness: { ...settings.harness, url: native.url, db: native.db },
      }),
      settings.messages,
    );
}
export async function startHarness(harness: Harness): Promise<void> {
  await harness.core.start({
    connection() {},
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    content() {},
    bootstrapComplete() {},
    invalidate() {},
  });
}
export async function nativePrompt(
  native: TestNative,
  id: string,
  text: string,
): Promise<void> {
  const previous = native.kind === "opencode-v1"
    ? new Set(
      (await native.request<{ info: { id: string } }[]>(
        `/session/${id}/message`,
      )).map((row) => row.info.id),
    )
    : undefined;
  await native.prompt(id, text);
  if (native.kind === "opencode-v2-server") {
    const { opencodeV2SessionID } = await import(
      "@otk/harness-opencode-v2-server"
    );
    await native.api.experimental.session.wait({
      sessionID: opencodeV2SessionID.decode(id),
    });
  } else {
    const { opencodeV1SessionID } = await import("@otk/harness-opencode-v1");
    await waitFor(
      () =>
        native.request<
          { info: { id: string; role: string; time: { completed?: number } } }[]
        >(`/session/${id}/message`),
      (rows) =>
        rows.some((row) =>
          !previous!.has(row.info.id) && row.info.role === "assistant" &&
          row.info.time.completed !== undefined
        ),
    );
    await waitFor(
      () => native.request<Record<string, unknown>>("/session/status"),
      (status) => !status[opencodeV1SessionID.decode(id)],
    );
  }
}

/** Admit a stopped historical transcript through the stock native API, not SQL. */
export async function seedUserSession(
  native: TestNative,
  title: string,
  texts: string[],
  files: { name: string; mime: string; dataBase64: string }[] = [],
): Promise<{ id: string; nativeID: string; messages: string[] }> {
  const session = await native.createSession(title);
  const messages: string[] = [];
  if (native.kind === "opencode-v1") {
    for (const text of texts) {
      const row = await native.request<{ info: { id: string } }>(
        `/session/${session.id}/message`,
        {
          method: "POST",
          body: {
            noReply: true,
            parts: [
              { type: "text", text },
              ...files.map((file) => ({
                type: "file",
                filename: file.name,
                mime: file.mime,
                url: `data:${file.mime};base64,${file.dataBase64}`,
              })),
            ],
          },
        },
      );
      messages.push(row.info.id);
    }
  } else {
    const info = await native.api.session.get({ sessionID: session.nativeID });
    await native.api.session.remove({ sessionID: session.nativeID });
    const clock = Date.now();
    const rows = texts.map((text, index) => {
      const id = `msg_fixture${crypto.randomUUID().replaceAll("-", "")}`;
      messages.push(id);
      return {
        id,
        type: "user",
        text,
        time: { created: clock + index },
        ...(files.length
          ? {
            files: files.map((file) => ({
              name: file.name,
              mime: file.mime,
              data: file.dataBase64,
              source: { type: "inline" },
            })),
          }
          : {}),
      };
    });
    const imported = await native.api.experimental.session.import({
      info,
      location: info.location,
      messages: rows,
    });
    if (imported.location.directory !== native.directory) {
      throw new Error("Historical fixture import changed its native directory");
    }
  }
  return { ...session, messages };
}
