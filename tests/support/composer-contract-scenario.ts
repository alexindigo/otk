// SPDX-License-Identifier: LGPL-3.0-only
import { hostedMessage, hostedRegistration } from "./hosted-registration.ts";
import { join } from "@std/path";
import { coreBackendFixture } from "./core-backend.ts";
import { cfg, fixture } from "./config.ts";
import { WsClient } from "./ws-client.ts";
import { resources } from "./resources.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { mapMessage, registration } from "@otk/harness-opencode-v1";
import type { Capabilities } from "@otk/harness";
import type {
  DirectoryCatalog,
  ModelCatalog,
  PromptInput,
} from "@otk/protocol";
import type {
  ControlRequest,
  Json,
  Profile,
  TestLease,
} from "./fixture-control.ts";

export async function composerContractScenario(profile: Profile) {
  const root = await fixture(), sent: PromptInput[] = [];
  let calls = 0;
  const pending = Promise.withResolvers<ModelCatalog>();
  const catalog: ModelCatalog = {
    defaultState: "unknown",
    providers: [{
      id: "connected",
      name: "Connected provider",
      models: [{
        id: "available",
        name: "Available model",
        variants: [],
        status: "active",
        free: false,
      }],
    }],
  };
  const capabilities: Capabilities = {};
  if (
    profile === "contract-composer-resource-attachments" ||
    profile === "contract-composer-no-resource-attachments"
  ) {
    const resource = {
      name: "specification",
      description: "MCP resource attachment",
      mime: "text/plain",
      uri: "otk-fixture://specification",
      server: "fixture",
    };
    const directoryCatalog: DirectoryCatalog = {
      directory: root,
      generation: "fixture",
      revision: 1,
      paths: { style: "posix" as const, separator: "/" },
      values: {
        files: {
          state: "ready" as const,
          revision: 1,
          value: [{
            path: "specification.md",
            canonicalPath: join(root, "specification.md"),
            directory: false,
          }],
        },
        resources: { state: "ready" as const, revision: 1, value: [resource] },
      },
    };
    capabilities.catalogs = {
      watch: (_directory, listener) => {
        listener(directoryCatalog);
        return Promise.resolve(directoryCatalog);
      },
      refresh: () => Promise.resolve(),
      demand: () => Promise.resolve(),
    };
    capabilities.files = {
      findFiles: () =>
        Promise.resolve([{ path: "specification.md", directory: false }]),
    };
    if (profile === "contract-composer-resource-attachments") {
      capabilities.resources = {
        listResources: () => Promise.resolve([resource]),
      };
    }
    pending.resolve(catalog);
  }
  let native: ReturnType<typeof hostedRegistration> | undefined;
  if (profile !== "contract-composer-none") {
    capabilities.prompt = {
      prompt: (input) => {
        sent.push(input);
        return Promise.resolve();
      },
      abort: () => Promise.resolve(),
    };
    capabilities.models = {
      listModels: () => {
        calls++;
        if (profile === "contract-composer-failed-variant") {
          return Promise.reject(new Error("Catalog offline"));
        }
        if (profile === "contract-composer-missing") {
          return calls === 1
            ? pending.promise
            : calls === 3
            ? Promise.reject(new Error("Refresh failed"))
            : Promise.resolve(catalog);
        }
        return pending.promise;
      },
    };
  }
  if (profile === "contract-composer-pending-choice") {
    capabilities.agents = {
      listAgents: () =>
        Promise.resolve([{ name: "build" }, {
          name: "review",
          model: { provider: "later", model: "choice" },
          variant: "high",
        }]),
    };
  }
  if (profile === "contract-composer-native-null") {
    const settings = cfg();
    settings.harness.db = join(root, "absent.db");
    const declared = registration(
      settings,
      (input) =>
        Promise.resolve(
          Response.json(
            new URL(String(input)).pathname === "/agent"
              ? [{
                name: "build",
                mode: "primary",
                description: null,
                color: null,
                model: null,
                variant: null,
              }]
              : { directory: root },
          ),
        ),
    );
    native = hostedRegistration(declared, settings.messages);
    capabilities.agents = native.capabilities.agents;
    resources().defer(
      "composer native null adapter",
      () => native!.core.stop(),
    );
  }
  const id = profile === "contract-composer-native-null"
    ? "opcv1-core"
    : "tstv1-core";
  const f = await coreBackendFixture(root, capabilities, id);
  if (
    ["contract-composer-missing", "contract-composer-failed-variant"].includes(
      profile,
    )
  ) {
    const list = f.app.backend.core.listMessages;
    f.app.backend.core.listMessages = async (...args) => {
      const page = await list(...args);
      const fields = profile === "contract-composer-missing"
        ? {
          model: { provider: "disconnected", model: "restored-model" },
          agent: "build",
        }
        : {
          agent: "review",
          model: { provider: "offline", model: "restored" },
          variant: "high",
        };
      return {
        ...page,
        prompt: page.prompt && { ...page.prompt, ...fields },
        items: page.items.map((message) =>
          message.role === "user" ? { ...message, ...fields } : message
        ),
      };
    };
  }
  if (profile === "contract-composer-native-null") {
    f.app.backend.core.listMessages = () =>
      Promise.resolve(
        f.page([
          hostedMessage(mapMessage(
            JSON.parse(
              JSON.stringify({
                id: "restored",
                sessionID: "core",
                role: "user",
                time: { created: 1 },
                agent: "build",
                model: null,
              }),
            ),
          )),
        ]),
      );
  }
  resources().defer(
    "composer catalog pending lifetime",
    () => pending.resolve({ providers: [], defaultState: "unknown" }),
  );
  const client = new WsClient(f.url);
  await client.connect(root);
  resources().defer("composer contract client", () => client.close());
  await client.rpc("prefs.set", { key: "theme", value: "otk-dark" });
  const baseline = await client.rpc<Record<string, Json>>("prefs.get", {});
  let lease: TestLease | undefined;
  const info = {
    root,
    url: f.url,
    nativeUrl: "",
    binary: nativeBinary,
    version: nativeVersion,
    pids: [Deno.pid],
    ports: [Number(new URL(f.url).port)],
  };
  const record = Deno.env.get("OTK_TEST_CONTROLLER_RECORD");
  if (record) await Deno.writeTextFile(record, JSON.stringify(info));
  return {
    info,
    async dispatch(frame: ControlRequest): Promise<unknown> {
      if (
        "lease" in frame.params && frame.params.lease !== undefined &&
        frame.params.lease !== lease?.lease
      ) throw new Error("Foreign composer contract lease");
      switch (frame.command) {
        case "beginTest":
          if (lease) throw new Error("Composer contract already leased");
          lease = { lease: crypto.randomUUID(), directory: root, baseline };
          return lease;
        case "endTest":
          pending.resolve({ providers: [], defaultState: "unknown" });
          lease = undefined;
          return null;
        case "observe":
          return { sent, calls, frames: client.frames, sessionID: id };
        case "productRpc":
          return await client.rpc(frame.params.method, frame.params.params);
        case "scenario":
          if (frame.params.action === "fail") {
            pending.reject(
              new Error("Catalog temporarily unreachable"),
            );
          } else if (frame.params.action === "release") {
            pending.resolve(
              profile === "contract-composer-native-null"
                ? {
                  defaultState: "configured",
                  default: { provider: "fixture", model: "plain" },
                  providers: [{
                    id: "fixture",
                    name: "Fixture provider",
                    models: [{
                      id: "plain",
                      name: "Plain model",
                      variants: [],
                      status: "active",
                      free: false,
                    }],
                  }],
                }
                : {
                  defaultState: "unknown",
                  providers: [{
                    id: "later",
                    name: "Later",
                    models: [{
                      id: "choice",
                      name: "Ready choice",
                      variants: ["high"],
                      status: "active",
                      free: false,
                    }],
                  }],
                },
            );
          } else if (
            frame.params.action === "succeed" &&
            profile === "contract-composer-pending-choice"
          ) {
            const [first] = sent;
            const part = first?.parts[0];
            if (!first?.messageID || part?.kind !== "text") {
              throw new Error("No first catalog prompt to complete");
            }
            // Publish the exact accepted prompt and its terminal reply, not
            // just the RPC return. The next send needs native turn settlement.
            const now = Date.now();
            f.app.connections.content(id, {
              op: "message.upsert",
              message: {
                id: first.messageID,
                sessionID: id,
                role: "user",
                time: { created: now },
                agent: first.agent,
                parts: [{
                  id: "catalog-first-prompt",
                  kind: "text",
                  synthetic: false,
                  blocks: [{
                    b: "paragraph",
                    inline: [{ i: "text", text: part.text }],
                  }],
                }],
              },
            });
            f.app.connections.content(id, {
              op: "message.upsert",
              message: {
                id: "catalog-first-reply",
                sessionID: id,
                role: "assistant",
                replyTo: first.messageID,
                time: { created: now + 1, completed: now + 1 },
                agent: first.agent ?? "build",
                model: { provider: "fixture", model: "default" },
                interrupted: false,
                tokens: {
                  input: 0,
                  output: 0,
                  reasoning: 0,
                  cache: { read: 0, write: 0 },
                },
                cost: null,
                parts: [],
              },
            });
          } else throw new Error("Unknown composer catalog action");
          return null;
        case "stop":
          pending.resolve({ providers: [], defaultState: "unknown" });
          await client.close();
          await f.app.stop();
          await native?.core.stop();
          return null;
        default:
          throw new Error("Command outside composer contract");
      }
    },
  };
}
