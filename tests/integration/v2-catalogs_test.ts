// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../support/transcript-publication.ts";
import { hostEnvironmentFiles } from "../../core/files/environment.ts";
import { hostedFixture } from "../support/hosted-registration.ts";
import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import {
  discoverV2,
  HistoryReader,
  registration,
  V2Client,
} from "@otk/harness-opencode-v2-server";
import {
  arrayReadCodec,
  historyAttachmentCodec,
  ProviderHistory,
  type ProviderReaders,
  type ProviderReadKinds,
  type ProviderReadOptions,
  type ProviderReadPort,
} from "@otk/harness";
import { hostedFailure } from "../../core/reports/contract-failure.ts";
import { OperationFailure } from "@otk/protocol";
import { cfg } from "../support/config.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import { McpFixture } from "../support/mcp.ts";
import { OpencodeV2Test } from "../support/opencode-v2.ts";
import { nativeKind } from "../support/native.ts";
import { resources, tempDir, withResources } from "../support/resources.ts";
import { waitFor } from "../support/opencode.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";

Deno.test({
  name:
    "OC2C4 native integration model catalog survives first-read invalidation",
  ignore: nativeKind !== "opencode-v2-server",
  fn: () =>
    withResources("native Claude integration catalog", async () => {
      const executable = join(await tempDir("claude-integration-"), "claude");
      await Deno.writeTextFile(
        executable,
        `#!/usr/bin/python3
import json, sys
for line in sys.stdin:
    request = json.loads(line)
    if request.get('request', {}).get('subtype') != 'initialize':
        continue
    result = dict(commands=[], agents=[], output_style='default', available_output_styles=['default'],
                  claude_code_version='2.1.248', account=dict(tokenSource='claude.ai', apiProvider='firstParty'),
                  models=[dict(value='opus', displayName='Fixture Opus', description='Fake model',
                               supportedEffortLevels=['high'])])
    print(json.dumps(dict(type='control_response', response=dict(subtype='success',
          request_id=request['request_id'], response=result))), flush=True)
`,
        { mode: 0o700 },
      );
      const native = await OpencodeV2Test.start(new FakeLlm(), {
        env: { OPENCODE_CLAUDE_PATH: executable },
      });
      const location = { directory: native.directory };
      await native.api.integration.connect.external({
        integrationID: "claude-agent",
        methodID: "claude-login",
        location,
      });
      const discovered = await waitFor(
        () => native.api.model.list({ location }),
        ({ data }) => data.some((model) => model.providerID === "claude-agent"),
        10_000,
      );
      assert(discovered.data.some((model) =>
        model.providerID === "claude-agent" && model.id === "opus"
      ));
      const entries = await native.api.config.get({ location });
      assertFalse(entries.some((entry) =>
        entry.type === "document" && !!entry.info.providers?.["claude-agent"]
      ));
      const settings = cfg();
      const refreshed = Promise.withResolvers<void>();
      const parked = Promise.withResolvers<void>();
      let reads = 0;
      const adapter = hostedFixture(
        registration,
        {
          serviceFile: native.serviceFile,
          harness: settings.harness,
          messages: settings.messages,
          digest: settings.digest,
          catalogs: settings.catalogs,
        },
        {},
        testPublication(settings.messages),
        undefined,
        () => {},
        async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path === "/api/config" && reads === 1) {
            adapter.native.catalogs!.catalogs.invalidate(native.directory, [
              "models",
            ]);
          }
          if (path === "/api/model" && ++reads === 2) {
            parked.resolve();
            await refreshed.promise;
          }
          return await fetch(input, init);
        },
      );
      resources().defer("native integration adapter", () =>
        adapter.core.stop());
      await adapter.core.start({
        connection: () => {},
        indexReset: () => {},
        indexUpsert: () => {},
        indexRemove: () => {},
        content: () => {},
        bootstrapComplete: () => {},
        invalidate: () => {},
      });
      const catalogs = adapter.native.catalogs!.catalogs;
      const saved: string[] = [];
      catalogs.bindSnapshots({
        read: () =>
          undefined,
        save: (_directory, kind, value) => {
          if (kind === "models") {
            saved.push(JSON.stringify(value));
          }
        },
      });
      const lease = catalogs.acquire(native.directory, true);
      const acquisition = lease.get("models");
      try {
        await Promise.race([parked.promise, acquisition]);
        assertEquals(saved.length, 1, "persist the first complete native read");
        const model = catalogs.peek(native.directory, "models")?.providers
          .find((provider) =>
            provider.id === "claude-agent"
          )?.models[0];
        assertEquals(model?.id, "opus");
        assertEquals(model?.variants, ["high"]);
        assertEquals(model?.free, null);
      } finally {
        refreshed.resolve();
        await acquisition;
        lease.release();
      }
    }),
});

Deno.test({
  name:
    "OC2C1 native directory catalogs preserve prices, variants, skills, commands, MCP and complete files",
  ignore: nativeKind !== "opencode-v2-server",
  fn: () =>
    withResources("V2 catalogs", async () => {
      const fake = new FakeLlm(),
        mcp = new McpFixture({
          templates: [{
            name: "By key",
            uriTemplate: "otk-fixture://items/{key}",
            mimeType: "text/plain",
          }],
        });
      const config: Record<string, unknown> = {
        providers: {
          fake: {
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: {
              baseURL: `http://127.0.0.1:${fake.port}/v1`,
              apiKey: "catalog-secret",
            },
            models: {
              scripted: {
                name: "Catalog model",
                variants: [{
                  id: "high",
                  settings: { reasoningEffort: "high" },
                }],
                cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }, {
                  tier: { type: "context", size: 200000 },
                  input: 2,
                  output: 3,
                  cache: { read: 1, write: 2 },
                }],
              },
            },
          },
        },
        commands: {
          hello: {
            template: "Do not expose command bodies",
            description: "Native hello",
          },
        },
        mcp: {
          servers: { fixture: { type: "remote", url: mcp.url, oauth: false } },
        },
      };
      const native = await OpencodeV2Test.start(fake, {
        config,
        prepare: async (test) => {
          const skill = `${test.directory}/skills/catalog-skill`;
          await Deno.mkdir(skill, { recursive: true });
          await Deno.writeTextFile(
            `${skill}/SKILL.md`,
            "---\nname: catalog-skill\ndescription: Catalog skill\n---\nDo not expose skill bodies\n",
          );
          config.skills = [`${test.directory}/skills`];
          await Deno.mkdir(`${test.directory}/docs`);
          await Deno.writeTextFile(
            `${test.directory}/.gitignore`,
            "ignored/\nignored.txt\n",
          );
          await Deno.mkdir(`${test.directory}/ignored`);
          await Deno.writeTextFile(
            `${test.directory}/ignored/private.txt`,
            "ignored native source",
          );
          await Deno.writeTextFile(
            `${test.directory}/ignored.txt`,
            "ignored native source",
          );
          for (let index = 0; index < 125; index++) {
            await Deno.writeTextFile(
              `${test.directory}/docs/file-${
                String(index).padStart(3, "0")
              }.md`,
              "fixture",
            );
          }
          await Deno.symlink(test.directory, `${test.directory}/cycle`);
        },
      });
      const target = await native.createSession(), settings = cfg();
      const adapter = hostedFixture(
        registration,
        {
          serviceFile: native.serviceFile,
          harness: settings.harness,
          messages: settings.messages,
          digest: settings.digest,
          catalogs: settings.catalogs,
        },
        {
          environment: {
            id: "host",
            epoch: 1,
            facets: { files: hostEnvironmentFiles() },
          },
        },
        testPublication(settings.messages),
      );
      resources().defer("catalog adapter", () => adapter.core.stop());
      await adapter.core.start({
        connection: () => {},
        indexReset: () => {},
        indexUpsert: () => {},
        indexRemove: () => {},
        content: () => {},
        bootstrapComplete: () => {},
        invalidate: () => {},
      });
      assertFalse(Object.hasOwn(adapter.capabilities, "resources"));
      const services = adapter.native.catalogs!;
      const models = await adapter.capabilities.models!.listModels(target.id);
      const model = models.providers.find((provider) => provider.id === "fake")!
        .models.find((model) => model.id === "scripted")!;
      assertEquals(model.variants, ["high"]);
      assertEquals(model.free, false);
      assertEquals(model.cost, undefined);
      assertEquals(model.costs?.length, 2);
      assertEquals(model.costs?.[1].tier, { type: "context", size: 200000 });
      assertEquals(models.default, { provider: "fake", model: "scripted" });
      assertEquals(models.defaultState, "configured");
      assert(
        model.provenance!.some((source) => source.source === "configuration"),
      );
      assertFalse(JSON.stringify(models).includes("catalog-secret"));
      const commands = await services.listCommands(target.id);
      assert(
        commands.some((command) =>
          command.name === "hello" && command.source === "unknown"
        ),
      );
      assert(
        commands.some((command) =>
          command.name === "catalog-skill" && command.source === "skill" &&
          !!command.skillID
        ),
      );
      const skills = await services.catalogs.get(native.directory, "skills");
      assertFalse(
        JSON.stringify(skills).includes("Do not expose skill bodies"),
      );
      const catalogs = await services.catalogs.get(
        native.directory,
        "resources",
      );
      assert(
        catalogs.some((resource) =>
          resource.name === "specification" && resource.server === "fixture" &&
          resource.uri === "otk-fixture://specification"
        ),
      );
      const templates = await services.catalogs.get(
        native.directory,
        "resourceTemplates",
      );
      assertEquals(
        templates.map((template) => [template.name, template.uriTemplate]),
        [["By key", "otk-fixture://items/{key}"]],
      );
      const files = await adapter.capabilities.files!.findFiles(
        target.id,
        "docs/file-",
      );
      assertEquals(files.length, 125);
      assertFalse(
        (await services.catalogs.get(native.directory, "files")).some((file) =>
          file.path.split("/").includes(".git") ||
          file.path.startsWith("cycle/") ||
          file.path === "ignored.txt" || file.path === "ignored" ||
          file.path.startsWith("ignored/")
        ),
      );
      const lease = services.catalogs.acquire(native.directory);
      await lease.get("files");
      await Deno.writeTextFile(
        `${native.directory}/docs/added.md`,
        "new fixture",
      );
      await waitFor(
        async () =>
          (await lease.get("files")).some((file) =>
            file.path === "docs/added.md"
          ),
        Boolean,
      );
      lease.release();
      assertFalse(
        mcp.requests.some((request) => request.method === "resources/read"),
      );
    }),
});

Deno.test({
  name:
    "OC2C2 native recall hydrates admitted bytes on intent through the existing bounded read codecs",
  ignore: nativeKind !== "opencode-v2-server",
  fn: () =>
    withResources("V2 history", async () => {
      const fake = new FakeLlm();
      fake.queue({ chunks: ["Recall fixture complete"] });
      const native = await OpencodeV2Test.start(fake),
        target = await native.createSession();
      await native.api.session.switchModel({
        sessionID: target.nativeID,
        model: { providerID: "fake", id: "scripted" },
      });
      await native.api.session.prompt({
        sessionID: target.nativeID,
        text: "Recall this admitted upload",
        files: [{
          uri: "data:text/plain;base64,YWRtaXR0ZWQgYnl0ZXM=",
          name: "admitted.txt",
          source: { type: "uri", uri: "file:///original/no-longer-present" },
        }],
      });
      await native.api.experimental.session.wait({
        sessionID: target.nativeID,
      });
      const db = new DatabaseSync(native.db, { readOnly: true });
      resources().defer("history readonly owner", () => db.close());
      let reads = 0;
      const reader = new HistoryReader(() => {
        reads++;
        return db;
      }, cfg().attachments);
      const readers: ProviderReaders = reader.readers();
      const port: ProviderReadPort = {
        async read<K extends keyof ProviderReadKinds>(
          kind: K,
          input: ProviderReadKinds[K]["input"],
          options: ProviderReadOptions,
        ): Promise<ProviderReadKinds[K]["result"]> {
          const run = readers[kind];
          if (!run) throw new Error("Test read not selected");
          try {
            return await run(
              input,
              options.signal ?? new AbortController().signal,
            );
          } catch (error) {
            throw hostedFailure(error);
          }
        },
        release: () => {},
      };
      const history = new ProviderHistory(port);
      resources().defer("history facade", () => history.close());
      assertEquals(reads, 0);
      const entries = await history.listHistory(undefined, native.directory);
      assertEquals(entries.length, 1);
      assertEquals(entries[0].input, "Recall this admitted upload");
      const ref = entries[0].parts[0];
      assert(ref.kind === "file" && ref.source === "history");
      assertEquals(ref.name, "admitted.txt");
      assertEquals(ref.size, 14);
      assertFalse(JSON.stringify(entries).includes("YWRtaXR0ZWQgYnl0ZXM="));
      const attachment = await history.attachment(ref);
      assertEquals(attachment.dataBase64, "YWRtaXR0ZWQgYnl0ZXM=");
      const decoder = historyAttachmentCodec.create();
      for (
        const chunk of historyAttachmentCodec.chunks(
          await history.attachments([ref]),
          1,
        )
      ) decoder.append(chunk);
      assertEquals(decoder.finish()[0].part, attachment);
      const headers = arrayReadCodec<typeof entries[number]>().create();
      headers.append(entries);
      assertEquals(headers.finish(), entries);
      await assertRejects(
        () =>
          history.attachments([ref, {
            messageID: ref.messageID,
            partID: "file:999",
          }]),
        OperationFailure,
      );
      const client = new V2Client(
        await discoverV2(native.serviceFile),
        30000,
        new AbortController().signal,
      );
      assertEquals(
        (await client.read(
          (api) => api.session.get({ sessionID: target.nativeID }),
          undefined,
          "interactive",
        )).id,
        target.nativeID,
      );
    }),
});

Deno.test({
  name:
    "OC2C3 shipped worker composes indexed transcripts, on-intent recall bytes and catalogs",
  ignore: nativeKind !== "opencode-v2-server",
  fn: () =>
    withResources("V2 shipped worker history", async () => {
      const fake = new FakeLlm();
      fake.queue({ chunks: ["Worker recall complete"] });
      const native = await OpencodeV2Test.start(fake),
        target = await native.createSession();
      await native.api.session.switchModel({
        sessionID: target.nativeID,
        model: { providerID: "fake", id: "scripted" },
      });
      await native.api.session.prompt({
        sessionID: target.nativeID,
        text: "Recall through the shipped worker",
        files: [{
          uri: "data:text/plain;base64,YWRtaXR0ZWQgYnl0ZXM=",
          name: "admitted.txt",
          source: { type: "uri", uri: "file:///original/no-longer-present" },
        }],
      });
      await native.api.experimental.session.wait({
        sessionID: target.nativeID,
      });
      const app = await SidecarTest.start(native), ws = new WsClient(app.url);
      resources().defer("worker history socket", () => ws.close());
      await ws.connect(native.directory, target.id);
      const welcome = await ws.wait((frame) => frame.t === "welcome");
      assert(welcome.t === "welcome");
      assert(welcome.sidecar.harness.capabilities?.includes("history"));
      assert(welcome.sidecar.harness.capabilities?.includes("usage"));
      const page = await ws.rpc<import("@otk/protocol").MessagePage>(
        "session.messages",
        { sessionID: target.id },
      );
      assert(page.prompt);
      const entries = await ws.rpc<import("@otk/protocol").HistoryEntry[]>(
        "history.list",
        {},
      );
      assertEquals(entries.length, 1);
      assertEquals(entries[0].input, "Recall through the shipped worker");
      assertFalse(JSON.stringify(entries).includes("YWRtaXR0ZWQgYnl0ZXM="));
      const ref = entries[0].parts[0];
      assert(ref.kind === "file" && ref.source === "history");
      assertEquals(ref.messageID, page.prompt.id);
      assertEquals(ref.size, 14);
      const attachments = await ws.rpc<
        { items: import("@otk/harness").HistoryAttachment[] }
      >("history.attachments", { refs: [ref] });
      assertEquals(
        attachments.items[0].part.dataBase64,
        "YWRtaXR0ZWQgYnl0ZXM=",
      );
      await assertRejects(() =>
        ws.rpc("history.attachments", {
          refs: [ref, { messageID: ref.messageID, partID: "file:999" }],
        })
      );
      const models = await ws.rpc<import("@otk/protocol").ModelCatalog>(
        "models.list",
        { sessionID: target.id },
      );
      assert(
        models.providers.some((provider) =>
          provider.id === "fake" &&
          provider.models.some((model) => model.id === "scripted")
        ),
      );
    }),
});
