// SPDX-License-Identifier: LGPL-3.0-only
import { fixture } from "./config.ts";
import { inboxBrowserFixture } from "./inbox-browser.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { resources } from "./resources.ts";
import { WsClient } from "./ws-client.ts";
import type { ControlRequest, Json, TestLease } from "./fixture-control.ts";
import type {
  DirectoryCatalog,
  ModelCatalog,
  QuestionRequest,
} from "@otk/protocol";

export const VISUAL_TIME = 1_790_000_000_000;
export const VISUAL_PARENT = "tstv1-otk";
export const VISUAL_CHILD = "tstv1-canonical-child";
const selection = { provider: "fixture", model: "studio" };
const catalog: ModelCatalog = {
  defaultState: "configured",
  default: selection,
  providers: [{
    id: "fixture",
    name: "Studio AI",
    models: [
      {
        id: "studio",
        name: "Studio",
        variants: ["high"],
        status: "active",
        free: false,
      },
      {
        id: "sketch",
        name: "Sketch",
        variants: [],
        status: "active",
        free: false,
      },
    ],
  }],
};
const question: QuestionRequest = {
  id: "visual-question",
  sessionID: VISUAL_CHILD,
  questions: [{
    header: "Review",
    text: "Which result should we keep?",
    options: [
      { label: "Keep both", description: "Retain the full record" },
      { label: "Keep the summary", description: "Retain the decision only" },
    ],
    multiple: false,
    custom: true,
  }],
};

/** An isolated deterministic harness behind the same shipped app and RPCs. */
export async function visualCanonScenario() {
  const root = await fixture();
  let asking = false;
  let loaded = false;
  const demands = new Set<string>();
  const watch = new Set<
    { directory: string; receive(value: DirectoryCatalog): void }
  >();
  const agents = [{
    name: "build",
    model: selection,
    variant: "high",
    primary: true,
    mention: false,
  }];
  const directoryCatalog = (directory: string): DirectoryCatalog => ({
    directory,
    generation: "visual-canon",
    revision: loaded ? 2 : 1,
    paths: { style: "posix", separator: "/" },
    values: {
      models: loaded
        ? { state: "ready", value: catalog, revision: 2 }
        : { state: "digesting", revision: 1 },
      agents: { state: "ready", value: agents, revision: 1 },
    },
  });
  const f = await inboxBrowserFixture(
    root,
    [],
    {
      [VISUAL_PARENT]: [{
        id: "visual-parent-message",
        sessionID: VISUAL_PARENT,
        role: "user",
        time: { created: VISUAL_TIME - 300_000 },
        agent: "build",
        model: selection,
        variant: "high",
        parts: [{
          id: "visual-parent-text",
          kind: "text",
          synthetic: false,
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: "Transcript for otk" }],
          }],
        }],
      }],
      [VISUAL_CHILD]: [{
        id: "visual-child-message",
        sessionID: VISUAL_CHILD,
        role: "user",
        time: { created: VISUAL_TIME - 299_999 },
        agent: "build",
        model: selection,
        variant: "high",
        parts: [{
          id: "visual-child-text",
          kind: "text",
          synthetic: false,
          blocks: [{
            b: "paragraph",
            inline: [{ i: "text", text: "Transcript for canonical-child" }],
          }],
        }],
      }],
    },
    undefined,
    undefined,
    {
      now: () => VISUAL_TIME - 1000,
      seed(entries) {
        const [parent, ...others] = entries;
        parent.title = "Approve the visual regression workflow";
        entries.push({
          ...parent,
          id: VISUAL_CHILD,
          parentID: VISUAL_PARENT,
          title: "Confirm the composer layout",
        });
        others[0].title =
          "Check deployment evidence and capture a separate result";
        others[2].status = "busy";
        for (const [i, entry] of entries.entries()) {
          entry.timeCreated = VISUAL_TIME - 300_000 + i;
          entry.timeUpdated = VISUAL_TIME - 60_000 + i;
          entry.activity = {
            work: {
              keys: entry.status === "busy" ? [`fixture-run:${entry.id}`] : [],
              fresh: true,
            },
            permissions: { keys: [], fresh: true },
            inputs: { keys: [], fresh: true },
          };
        }
      },
      capabilities: {
        promptDelivery: true,
        permissions: {
          listPermissions: () => Promise.resolve([]),
          replyPermission: () => Promise.resolve(),
        },
        agents: { listAgents: () => Promise.resolve(agents) },
        models: { listModels: () => Promise.resolve(catalog) },
        catalogs: {
          watch(directory, receive, signal) {
            const lease = { directory, receive };
            watch.add(lease);
            signal.addEventListener("abort", () => watch.delete(lease), {
              once: true,
            });
            const value = directoryCatalog(directory);
            receive(value);
            return Promise.resolve(value);
          },
          demand(directory, { kinds, intent }) {
            if (intent === "consumer" && kinds.includes("models")) {
              demands.add(directory);
              loaded = true;
              for (const lease of watch) {
                if (lease.directory === directory) {
                  lease.receive(
                    directoryCatalog(directory),
                  );
                }
              }
            }
            return Promise.resolve();
          },
          refresh(directory) {
            for (const lease of watch) {
              if (lease.directory === directory) {
                lease.receive(
                  directoryCatalog(directory),
                );
              }
            }
            return Promise.resolve();
          },
        },
        questions: {
          listQuestions: (sessionID) =>
            Promise.resolve(
              asking && sessionID === VISUAL_CHILD ? [question] : [],
            ),
          answerQuestion: () => Promise.resolve(),
        },
      },
    },
  );
  const entry = f.entries[0];
  const client = new WsClient(f.url);
  await client.connect(entry.directory, VISUAL_PARENT);
  resources().defer("visual canon control client", () => client.close());
  await client.rpc("prefs.set", { key: "theme", value: "otk-dark" });
  await client.rpc("prefs.set", { key: "animationsOff", value: true });
  await client.rpc("tasks.create", {
    directory: entry.directory,
    name: "Release readiness and visual approval",
    sessions: [VISUAL_PARENT],
  });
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
      if ("lease" in frame.params && frame.params.lease !== lease?.lease) {
        throw new Error("Foreign canonical visual lease");
      }
      switch (frame.command) {
        case "beginTest":
          if (lease) throw new Error("Canonical scene already leased");
          lease = {
            lease: crypto.randomUUID(),
            directory: entry.directory,
            baseline,
          };
          return lease;
        case "endTest":
          lease = undefined;
          return null;
        case "productRpc":
          return await client.rpc(frame.params.method, frame.params.params);
        case "observe":
          return { demands: [...demands] };
        case "scenario": {
          const action = frame.params.action;
          if (frame.params.target === "model-catalog" && action === "hold") {
            loaded = false;
            demands.clear();
            return null;
          }
          if (action === "hold" || action === "release") {
            f.update(VISUAL_PARENT, {
              status: action === "hold" ? "busy" : "idle",
              activity: {
                work: {
                  keys: action === "hold" ? ["fixture-run:canonical"] : [],
                  fresh: true,
                },
                permissions: { keys: [], fresh: true },
                inputs: { keys: [], fresh: true },
              },
            });
          } else if (action === "freeze" || action === "thaw") {
            asking = action === "freeze";
            f.update(VISUAL_CHILD, {}, {
              permissions: [],
              inputs: asking ? [question.id] : [],
            });
            f.publish(
              VISUAL_CHILD,
              asking ? { op: "question.upsert", request: question } : {
                op: "question.remove",
                sessionID: VISUAL_CHILD,
                requestID: question.id,
              },
            );
          } else throw new Error("Unknown canonical visual action");
          return null;
        }
        case "stop":
          await client.close();
          await f.app.stop();
          return null;
        default:
          throw new Error("Command outside canonical visual scenario");
      }
    },
  };
}
