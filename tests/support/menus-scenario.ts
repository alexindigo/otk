// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../fixtures/permission-options.ts";
import type { Capabilities } from "@otk/harness";
import type {
  PermissionReply,
  PermissionRequest,
  PromptInput,
} from "@otk/protocol";
import { fixture } from "./config.ts";
import {
  coreBackendFixture,
  publishFixturePermissions,
} from "./core-backend.ts";
import { inboxBrowserFixture } from "./inbox-browser.ts";
import { consumerAssets } from "./consumer-builds.ts";
import { publicUiScenario } from "./public-ui-scenario.ts";
import { menusMessages } from "./menus-data.ts";
import { filePreviewMessages } from "./file-preview-messages.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { resources } from "./resources.ts";
import { WsClient } from "./ws-client.ts";
import type {
  ControlRequest,
  Json,
  Profile,
  TestLease,
} from "./fixture-control.ts";

/** Closed external-backend scenes preserve the original absent-capability contracts. */
export async function menusScenario(profile: Profile) {
  if (profile === "contract-menus-dialog") {
    return await publicUiScenario("dialog");
  }
  const root = await fixture(),
    sends: PromptInput[] = [],
    replies: PermissionReply[] = [],
    answers: unknown[] = [];
  let aborts = 0;
  // The external harness owns explicit run evidence, not a status-to-lamp fallback.
  const work = (keys: string[]) => {
    f.app.index.upsert({
      ...f.app.index.get("tstv1-core")!,
      status: keys.length ? "busy" : "idle",
      activity: { work: { keys, fresh: true } },
    });
  };
  const capabilities: Capabilities = {};
  const permission: PermissionRequest = {
    id: "permission",
    sessionID: "tstv1-core",
    kind: "bash",
    title: "Probe",
    time: 1,
    detail: { kind: "bash", command: "true" },
    patterns: ["true"],
    alwaysPatterns: ["true"],
    options: standardPermissionOptions,
  };
  const pendingPermissions = () => replies.length ? [] : [permission];
  if (profile === "contract-menus-hints") {
    capabilities.prompt = {
      prompt: (input) => {
        sends.push(input);
        const part = input.parts[0];
        if (!input.messageID || part?.kind !== "text") {
          throw new Error("The shortcut fixture expects a text prompt");
        }
        // A successful response alone cannot settle the delivery queue.
        const now = Date.now();
        f.app.connections.content(input.sessionID, {
          op: "message.upsert",
          message: {
            id: input.messageID,
            sessionID: input.sessionID,
            role: "user",
            time: { created: now },
            parts: [{
              id: "shortcut-prompt",
              kind: "text",
              synthetic: false,
              blocks: [{
                b: "paragraph",
                inline: [{ i: "text", text: part.text }],
              }],
            }],
          },
        });
        f.app.connections.content(input.sessionID, {
          op: "message.upsert",
          message: {
            id: `${input.messageID}-reply`,
            sessionID: input.sessionID,
            replyTo: input.messageID,
            role: "assistant",
            time: { created: now + 1, completed: now + 1 },
            agent: input.agent ?? "build",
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
        return Promise.resolve();
      },
      abort: () => {
        aborts++;
        work([]);
        return Promise.resolve();
      },
    };
  }
  if (profile === "contract-menus-permission") {
    capabilities.permissions = {
      listPermissions: () => Promise.resolve(pendingPermissions()),
      replyPermission: (input) => {
        replies.push(input);
        publishFixturePermissions(
          f.app,
          permission.sessionID,
          pendingPermissions(),
        );
        return Promise.resolve();
      },
    };
  }
  if (profile === "contract-menus-question") {
    capabilities.questions = {
      listQuestions: () =>
        Promise.resolve([{
          id: "question",
          sessionID: "tstv1-core",
          questions: [{
            header: "Choice",
            text: "Choose one",
            multiple: false,
            custom: true,
            options: [{ label: "Option", description: "A choice" }],
          }],
        }]),
      answerQuestion: (_id, value) => {
        answers.push(value ?? null);
        return Promise.resolve();
      },
    };
  }
  const core = [
    "contract-menus-hints",
    "contract-menus-permission",
    "contract-menus-question",
  ].includes(profile);
  const f = core
    ? await coreBackendFixture(root, capabilities)
    : await inboxBrowserFixture(
      root,
      [],
      profile === "contract-menus-files"
        ? { "tstv1-otk": await filePreviewMessages(root) }
        : profile === "contract-menus-content" ||
            profile === "contract-menus-work-reveal"
        ? { "tstv1-otk": menusMessages }
        : {},
      profile === "contract-menus-context"
        ? await consumerAssets("context")
        : profile === "contract-menus-work-reveal"
        ? await consumerAssets("panel")
        : undefined,
    );
  if (capabilities.permissions) {
    publishFixturePermissions(
      f.app,
      permission.sessionID,
      pendingPermissions(),
    );
  }
  if ("add" in f) {
    f.add({ ...f.entries[0], id: "tstv1-second", title: "Second session" });
    for (let n = 1; n < 10; n++) {
      f.add({
        ...f.entries[0],
        id: `tstv1-r2-session-${n}`,
        title: `Menu session ${n}`,
      });
    }
  }
  const c = new WsClient(f.url);
  await c.connect(
    "entries" in f ? f.entries[0].directory : root,
    "entries" in f ? f.entries[0].id : f.session.id,
  );
  resources().defer("menus control client", () => c.close());
  await c.rpc("prefs.set", { key: "theme", value: "otk-dark" });
  const baseline = await c.rpc<Record<string, Json>>("prefs.get", {});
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
      ) throw new Error("Foreign menus lease");
      switch (frame.command) {
        case "beginTest":
          if (lease) throw new Error("Menus scene already leased");
          lease = {
            lease: crypto.randomUUID(),
            directory: "entries" in f ? f.entries[0].directory : root,
            baseline,
          };
          return lease;
        case "endTest":
          lease = undefined;
          return null;
        case "observe":
          return {
            sends,
            aborts,
            replies,
            answers,
            entries: "entries" in f ? f.entries : [],
            frames: c.frames,
          };
        case "productRpc":
          return await c.rpc(frame.params.method, frame.params.params);
        case "scenario":
          if (
            "update" in f && frame.params.action === "hold" &&
            frame.params.sessionID === "tstv1-crumb-path"
          ) {
            for (let n = 1; n < 10; n++) {
              f.update(`tstv1-r2-session-${n}`, {
                parentID: n > 1 ? `tstv1-r2-session-${n - 1}` : undefined,
                status: "busy",
              });
            }
            f.update("tstv1-otk", { parentID: "tstv1-r2-session-9" });
            return null;
          }
          if (
            "update" in f && frame.params.action === "release" &&
            frame.params.sessionID === "tstv1-r2-session-2"
          ) {
            f.update(frame.params.sessionID, { status: "idle" });
            return null;
          }
          if (
            profile === "contract-menus-hints" && frame.params.action === "hold"
          ) {
            work(["shortcut-held-run"]);
          } else if (
            "update" in f && frame.params.action === "hold" &&
            frame.params.sessionID === "tstv1-second"
          ) f.update("tstv1-second", { status: "busy" });
          else if (
            "entries" in f && ["freeze", "thaw"].includes(frame.params.action)
          ) {
            f.app.connections.connection(
              frame.params.action === "freeze" ? "reconnecting" : "connected",
            );
          } else throw new Error("Unknown menus scenario action");
          return null;
        case "stop":
          await c.close();
          await f.app.stop();
          return null;
        default:
          throw new Error("Command outside menus scene");
      }
    },
  };
}
