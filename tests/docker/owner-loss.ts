// SPDX-License-Identifier: LGPL-3.0-only
import { hostedFixture } from "../support/hosted-registration.ts";
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { stringify } from "@std/toml";
import { DatabaseSync } from "node:sqlite";
import {
  createDockerHarness,
  createDockerProfile,
  type DockerProfile,
  runPodman,
  SHIPPED_TEMPLATE,
} from "@otk/containers";
import {
  opencodeV2SessionID as ids,
  registration,
} from "@otk/harness-opencode-v2-server";
import { v2ReadCodecs } from "../../core/digest/providers.ts";
import {
  type ContentSession,
  isAssistantTerminal,
  type MessagePage,
  type NativeSourceView,
  type ServerFrame,
} from "@otk/protocol";
import { startApplication } from "../../application.ts";
import { config } from "../../core/config/loader.ts";
import { InstanceDigest } from "../../core/digest/runtime.ts";
import { ProgramContainerRuntime } from "../../core/features/program-container-runtime.ts";
import { InstanceRegistry } from "../../core/instances.ts";
import { TranscriptPublication } from "../../core/transcript-publication.ts";
import {
  describeContainer,
  describeInstance,
  type InstanceDescriptor,
  selectHarness,
} from "../../harness-selection.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import { OpencodeV2Test } from "../support/opencode-v2.ts";
import { waitFor } from "../support/opencode.ts";
import { resources, withResources } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";
import { ownerLossEndings, OwnerLossFence } from "./owner-loss-fence.ts";

const reply = "right-finished"; // Deliberately no newline: the live tail batches.

async function verifyOwnerLoss() {
  assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
  const lan = await fixtureAddress();
  const model = new FakeLlm(lan);
  const native = await OpencodeV2Test.start(new FakeLlm());
  const directory = native.directory;
  // Publish a real host project without depending on an unrelated cold host
  // session.create RPC. Only the Right reply participates in the fault.
  await native.createSession("Host project seed");
  const fence = new OwnerLossFence();
  resources().defer("cancel owner-loss HTTP fence", () => fence.close());
  const { url, rightSource } = await startFixture(native, model, fence);
  const ws = new WsClient(url);
  await ws.connect(directory);
  const { id: sessionID, owner } = await openRight(ws, directory);
  const { db, key } = rightSource();
  assertEquals(owner, key);
  const nativeID = ids.decode(sessionID);
  fence.scope(nativeID);
  const name = `otk-oc-${key}`;
  const running = await inspectContainer(name);
  assert(/^[0-9a-f]{64}$/.test(running.id) && running.running);

  ws.lease({ directory, selected: sessionID, rows: [], crumbs: [] });
  ws.send({ t: "subscribe", sessionID });
  const baseline = await ws.rpc<MessagePage>("session.messages", { sessionID });
  assertEquals(baseline.session.owner, key);
  const idle = await waitFor(
    () => ws.entry(sessionID),
    (entry) =>
      entry?.status === "idle" && entry.activityAuthority === "current",
  );
  const priorTerminal = idle?.activity?.terminal;
  const input = `forced owner loss ${crypto.randomUUID()}`;
  const provider = model.queueHeld({ forPrompt: input, chunks: [reply] });
  const beforePrompt = ws.frames.length;
  let messageID: string;
  try {
    await ws.rpc("session.prompt", {
      sessionID,
      mode: "normal",
      parts: [{ kind: "text", text: input }],
      model: { provider: "fake", model: "scripted" },
    });
    const [delta] = await waitFor(
      () => [...fence.deltas],
      (deltas) => deltas.length > 0,
    );
    ({ messageID } = delta);
    assertEquals(delta.text, reply);
    assert(!baseline.items.some(({ id }) => id === messageID));
    await verifyPreterminalSource(ws, sessionID, messageID);
    const busy = await waitFor(
      () => ws.entry(sessionID),
      (entry) =>
        entry?.status === "busy" && entry.activityAuthority === "current",
    );
    assertEquals(busy?.activity?.terminal, priorTerminal);
    assert(model.active > 0, "Provider finished before the fences were armed");
    const beforeFinish = ws.frames.length;
    fence.arm();
    console.log("owner-loss raw source", { sessionID, nativeID, ...delta });
    provider.release();

    // Execution success is the native finish witness, not a guess based on
    // part-row visibility (the row can already exist during streaming).
    await waitFor(
      () => [...fence.endings],
      (events) =>
        ownerLossEndings.every((type) =>
          events.some((event) =>
            event.type === type && (type === "session.execution.succeeded" ||
              event.messageID === messageID)
          )
        ),
    );
    assertEquals(fence.deltas, [delta]);
    const stored = readNativeText(db, nativeID, messageID);
    assertEquals(stored, [{ ordinal: delta.ordinal, text: reply }]);
    await waitFor(
      () => [...fence.reads],
      (paths) => paths.includes("/api/session/active"),
    );
    const stillBusy = ws.entry(sessionID);
    assertEquals(stillBusy?.status, "busy");
    assertEquals(stillBusy?.activityAuthority, "current");
    assertEquals(stillBusy?.activity?.terminal, priorTerminal);
    const premature = ws.frames.slice(beforeFinish).filter((frame) =>
      crossedFence(frame, sessionID, messageID, priorTerminal)
    );
    assertEquals(
      premature,
      [],
      "Terminal or live page reached OTK before Stop",
    );
    assert(
      !ws.frames.slice(beforePrompt).some((frame) =>
        publishesTail(frame, sessionID, messageID)
      ),
      "The newline-free tail must still be held from live subscribers",
    );
    console.log("owner-loss native finish fenced", {
      sessionID,
      messageID,
      stored,
      endings: fence.endings,
      reads: [...fence.reads],
    });

    assertEquals(
      await ws.rpc("programs.container.stop", { instance: key }),
      true,
    );
    assertEquals(readNativeText(db, nativeID, messageID), stored);
  } finally {
    provider.release();
    await ws.close();
  }

  const stopped = await inspectContainer(name);
  assertEquals(stopped.id, running.id);
  assertEquals(stopped.startedAt, running.startedAt);
  assertEquals(stopped.running, false);
  assert(["stopped", "exited"].includes(stopped.status));
  assert(stopped.finishedAt && stopped.finishedAt !== running.finishedAt);
  console.log("owner-loss stopped", { instance: key, ...stopped });
  const browser = await new Deno.Command("node", {
    args: [file("./owner-loss-browser.mjs"), url, sessionID, messageID, reply],
    signal: AbortSignal.timeout(120_000),
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  assertEquals(
    await inspectContainer(name),
    stopped,
    "Fresh browser must not start or replace the stopped container",
  );
  assert(browser.success, "Stopped Chromium must render the exact held reply");
}

async function verifyPreterminalSource(
  ws: WsClient,
  sessionID: string,
  messageID: string,
) {
  const header = await ws.wait((frame) =>
    frame.t === "content" && frame.sessionID === sessionID &&
    frame.event.op === "message.upsert" &&
    frame.event.message.id === messageID &&
    frame.event.message.source !== undefined
  );
  assert(header.t === "content" && header.event.op === "message.upsert");
  const message = header.event.message;
  assert(message.role === "assistant" && !isAssistantTerminal(message));
  const ref = message.source?.ref;
  assert(ref);
  const text = await waitFor(async () => {
    const source = await ws.rpc<NativeSourceView>("source.get", {
      sessionID,
      ref,
    });
    assert(!source.truncated);
    const raw: { content: { type: string; text?: string }[] } = JSON.parse(
      source.preview,
    );
    return raw.content.filter(({ type }) => type === "text").map(({ text }) =>
      text
    );
  }, (parts) => parts.includes(reply));
  assertEquals(text, [reply]);
}

function crossedFence(
  frame: ServerFrame,
  sessionID: string,
  messageID: string,
  priorTerminal: number | undefined,
): boolean {
  if (frame.t === "index.snapshot" || frame.t === "index.patch") {
    const entries = frame.t === "index.snapshot"
      ? frame.entries
      : frame.ops.flatMap((op) => op.op === "upsert" ? [op.entry] : []);
    return entries.some((entry) =>
      entry.id === sessionID &&
      entry.activityAuthority === "current" &&
      (entry.status !== "busy" || entry.activity?.terminal !== priorTerminal)
    );
  }
  return (frame.t === "content" && frame.sessionID === sessionID &&
    frame.event.op === "message.upsert" &&
    frame.event.message.id === messageID &&
    isAssistantTerminal(frame.event.message)) ||
    (frame.t === "load.chunk" && frame.load.scope.kind === "session-messages" &&
      frame.load.scope.sessionID === sessionID &&
      frame.data.kind === "message-page" &&
      frame.data.page !== null);
}

function publishesTail(
  frame: ServerFrame,
  sessionID: string,
  messageID: string,
): boolean {
  if (frame.t !== "content" || frame.sessionID !== sessionID) return false;
  const event = frame.event;
  if (event.op === "message.upsert" && event.message.id === messageID) {
    return event.message.parts.some((part) =>
      part.kind === "text" && contentHasTail(part)
    );
  }
  if (event.op === "part.upsert" && event.messageID === messageID) {
    return event.part.kind === "text" && contentHasTail(event.part);
  }
  return event.op === "part.blocks" && event.messageID === messageID &&
    contentHasTail(event);
}

function contentHasTail(
  part: { blocks: unknown[]; pending?: { text: string } },
) {
  return part.pending?.text === reply ||
    JSON.stringify(part.blocks).includes(reply);
}

function readNativeText(dbPath: string, nativeID: string, messageID: string) {
  using db = new DatabaseSync(dbPath, { readOnly: true });
  return db.prepare(`
    SELECT ordinal, json_extract(data, '$.text') AS text
    FROM session_part WHERE session_id = ? AND message_id = ? AND type = 'text'
    ORDER BY ordinal
  `).all(nativeID, messageID);
}

async function openRight(ws: WsClient, directory: string) {
  const frame = await ws.wait((frame) =>
    frame.t === "projects.order" &&
    frame.projects.some((item) => item.directories.includes(directory))
  );
  assert(frame.t === "projects.order");
  const project =
    frame.projects.find((item) => item.directories.includes(directory))!.id;
  const { id } = await ws.rpc<{ id: string }>("programs.create", {
    name: "Right",
  });
  await ws.rpc("execution.set", {
    scope: { kind: "program", id },
    mode: "container",
    template: SHIPPED_TEMPLATE.name,
  });
  await ws.rpc("programs.assign", { project, program: id });
  const session = await ws.rpc<ContentSession>("session.create", {
    directory,
    title: "Right owner-loss guard",
  });
  assertEquals(session.ownerKind, "container-default");
  return session;
}

function file(path: string): string {
  return fromFileUrl(new URL(path, import.meta.url));
}

async function startFixture(
  native: OpencodeV2Test,
  model: FakeLlm,
  fence: OwnerLossFence,
) {
  const environment = Deno.env.toObject();
  const settings = join(native.root, "owner-loss.toml");
  const state = join(native.root, "otk-state");
  await Deno.writeTextFile(
    settings,
    stringify({
      server: { port: 0 },
      auth: { type: "none" },
      state: { path: state },
      harness: { type: "opencode-v2-server" },
    }),
  );
  const cfg = config({
    defaultsPath: file("../../defaults/otk.toml"),
    overlayPath: settings,
    env: {},
  });
  const shared = join(native.root, "container-config");
  await Deno.mkdir(shared);
  const overlay = join(shared, "opencode.json");
  await Deno.writeTextFile(
    overlay,
    JSON.stringify({
      model: "fake/scripted",
      experimental: { part_rows: true },
      providers: {
        fake: {
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: {
            baseURL: `http://${model.hostname}:${model.port}/v1`,
            apiKey: "fixture",
          },
          models: { scripted: { name: "scripted" } },
        },
      },
    }),
  );
  const { claude: _claude, ...recipe } = SHIPPED_TEMPLATE;
  const template = {
    ...recipe,
    mounts: [native.directory, shared],
    shared: [],
    opencode_config: overlay,
  };
  const diagnostic: import("@otk/protocol").DiagnosticSink = (
    level,
    message,
    cause,
  ) => {
    if (level !== "info") console.warn(message, cause ?? "");
  };
  const selected = await selectHarness(cfg.harness, native.discoveryEnv);
  const host = describeInstance(cfg, selected, native.discoveryEnv);
  assert(host.kind === "opencode-v2-server");
  const adapter = (
    instance: Exclude<InstanceDescriptor, { kind: "opencode-v1" }>,
    fetcher?: typeof fetch,
  ) => {
    // Right uses the adapter's supported digest-free composition. A parallel
    // digest worker can read terminal facts directly from SQLite and would
    // bypass this fixture's HTTP/SSE observation fence.
    const digest = fetcher ? undefined : new InstanceDigest(instance, {
      reads: v2ReadCodecs,
      provider: "opencode-v2-server",
      native: {
        ...instance.native,
        attachments: cfg.attachments,
        requestms: cfg.harness.requestms,
      },
      policy: cfg.digest,
      keepNewerMetadata: true,
    }, diagnostic);
    const transcript = new TranscriptPublication(cfg.messages);
    const makeInner = ({ serviceFile } = instance.native) =>
      hostedFixture(
        registration,
        {
          serviceFile,
          harness: cfg.harness,
          messages: cfg.messages,
          digest: cfg.digest,
          catalogs: cfg.catalogs,
          attachments: cfg.attachments,
        },
        { digest: digest?.bridge },
        transcript,
        instance.kind === "opencode-v2-server"
          ? instance.native.initialService
          : undefined,
        (error) => diagnostic("warn", `V2 ${instance.id}`, error),
        fetcher,
        digest?.bridge,
      );
    return { digest, transcript, makeInner };
  };
  const local = adapter(host);
  const instances = new InstanceRegistry<InstanceDescriptor>(
    host,
    local.makeInner(),
    local.digest,
    true,
    local.transcript,
  );
  let right: ReturnType<typeof describeContainer> | undefined;
  let owned: DockerProfile | undefined;
  resources().defer(
    "remove only the owned Right profile and container",
    async () => {
      if (!owned) return;
      const { key, dataDir, install } = owned;
      const id = await podman(
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `label=otk.install=${install}`,
        "--filter",
        `label=otk.instance=${key}`,
        "--filter",
        `label=otk.data=${dataDir}`,
      );
      if (id) {
        assert(
          /^[0-9a-f]{64}$/.test(id),
          "Expected only one owned Right container",
        );
        await podman("rm", "-f", id);
      }
      await Deno.remove(dataDir, { recursive: true });
    },
    30_000,
  );
  const programContainers: ProgramContainerRuntime =
    new ProgramContainerRuntime(
      template.name,
      [{
        name: template.name,
        label: template.label,
        network: template.network,
        kind: "injected",
        opencode: template.opencode.version,
        mounts: template.mounts,
      }],
      undefined,
      async ({ scope, template: name }, generation, signal) => {
        assert(!owned && scope.kind === "program" && name === template.name);
        owned = await createDockerProfile(
          template,
          scope,
          generation,
          state,
          environment,
        );
        signal.throwIfAborted();
        const descriptor = right = describeContainer(state, owned, environment);
        const { digest, transcript, makeInner } = adapter(
          descriptor,
          fence.fetch,
        );
        const lifecycle = createDockerHarness({
          config: descriptor.docker,
          statePath: state,
          attachOnly: true,
          makeInner,
          status: (status, cause) =>
            programContainers.publishStatus(descriptor.id, status, cause),
        });
        return programContainers.add({
          instance: instances.add(descriptor, lifecycle, digest, transcript),
          lifecycle,
          scope,
          generation,
          template: name,
          templateLabel: template.label,
        });
      },
      diagnostic,
    );
  const app = await startApplication(cfg, instances, file("../../web/dist/"), {
    programContainers,
    diagnostic,
  });
  resources().defer("stop owner-loss application", () => app.stop(), 30_000);
  return {
    url: `http://127.0.0.1:${(app.server.addr as Deno.NetAddr).port}`,
    rightSource() {
      assert(right);
      return { key: right.id, db: right.native.db };
    },
  };
}

async function fixtureAddress(): Promise<string> {
  const links = await new Deno.Command("ip", {
    args: ["-o", "-4", "addr", "show", "scope", "global"],
    signal: AbortSignal.timeout(10_000),
  }).output();
  assert(links.success);
  const address = new TextDecoder().decode(links.stdout).match(
    /\binet (10\.\d+\.\d+\.\d+)\//,
  )?.[1];
  assert(
    address,
    "Disposable Docker guest needs a private LAN provider address",
  );
  return address;
}

async function podman(...args: string[]): Promise<string> {
  const result = await runPodman(args, { signal: AbortSignal.timeout(15_000) });
  assertEquals(result.code, 0, result.stderr);
  return result.stdout.trim();
}

async function inspectContainer(name: string) {
  const [record]: {
    Id: string;
    State: {
      Running: boolean;
      Status: string;
      StartedAt: string;
      FinishedAt: string;
    };
  }[] = JSON.parse(await podman("container", "inspect", name));
  const {
    Running: running,
    Status: status,
    StartedAt: startedAt,
    FinishedAt: finishedAt,
  } = record.State;
  return { id: record.Id, running, status, startedAt, finishedAt };
}

if (import.meta.main) {
  await withResources("forced Docker V2 owner loss", verifyOwnerLoss);
}
