// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  type AdapterSettingsSnapshot,
  type ContentSession,
  decodePeerMessage,
  type HistoryEntry,
  type MessagePage,
  peerVersion,
  type ProgramContainerStatus,
  type ProgramsFrame,
  type ServerFrame,
  type SessionListPage,
  type SigningFrame,
  type SigningKeyRef,
  type TaskRecord,
} from "@otk/protocol";
import { opencodeV2SessionID as ids } from "@otk/harness-opencode-v2-server";
import {
  containerEnvironmentView,
  createDockerHarness,
  createDockerProfile,
  dockerConfigForProfile,
  dockerPaths,
  loadDockerProfile,
  recordedDockerProfiles,
  SHIPPED_TEMPLATE,
} from "@otk/containers";
import type { HarnessSink } from "@otk/harness";
import { RequestFailure, TerminalSocket } from "@otk/client";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { dirname, fromFileUrl, join } from "@std/path";
import { stringify } from "@std/toml";
import { FakeLlm } from "../support/fake-llm.ts";
import {
  dockerPodman,
  dockerSidecar,
  storeContainer,
} from "../support/opencode-docker.ts";
import { OpencodeTest, waitFor } from "../support/opencode.ts";
import { nativeVersion } from "../support/provider-cache.ts";
import { resources, tempDir, withResources } from "../support/resources.ts";
import { WsClient } from "../support/ws-client.ts";
import type { TerminalInfo } from "@otk/protocol";
import { verifyProviderRelay } from "./provider-relay.ts";
import { verifyExternalProvider } from "./external-provider.ts";
import { SidecarTest, sourceSidecarArgs } from "../support/sidecar.ts";
import { otkEndpoint } from "../support/bound-endpoint.ts";
import { OpencodeV2Test } from "../support/opencode-v2.ts";
import { ownedProcess } from "../support/process.ts";
import { encodeBase64 } from "@std/encoding/base64";
import { WebSocketPeerTransport } from "../../core/peers/websocket.ts";
import { fakeAcp } from "./fake-acp.ts";
import {
  adapterSettingsMigrations,
  AdapterSettingsStore,
  OtkDb,
} from "@otk/store";
import composition from "../fixtures/adapter-composition.json" with {
  type: "json",
};

async function signingGit(cwd: string, ...args: string[]) {
  const result = await new Deno.Command("git", {
    cwd,
    args,
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      SSH_AUTH_SOCK: "",
    },
  }).output();
  assert(result.success, new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
}

async function fixtureSigningAgent(root: string) {
  const sock = join(root, "agent");
  const agent = new Deno.Command("ssh-agent", {
    args: ["-D", "-a", sock],
    stdout: "null",
    stderr: "inherit",
  }).spawn();
  resources().defer("stop test signing agent", async () => {
    agent.kill("SIGTERM");
    await agent.status;
  });
  await waitFor(
    () => Deno.stat(sock).then((s) => s.isSocket === true, () => false),
    Boolean,
    5_000,
  );
  for (const label of ["program-key", "project-key", "outside-key"]) {
    const key = join(root, label);
    assert(
      (await new Deno.Command("ssh-keygen", {
        args: ["-q", "-t", "ed25519", "-N", "", "-C", label, "-f", key],
      }).output()).success,
    );
    assert(
      (await new Deno.Command("ssh-add", {
        args: [key],
        env: { SSH_AUTH_SOCK: sock },
      }).output()).success,
    );
  }
  return sock;
}

async function fixtureSigningKeys(
  ws: WsClient,
): Promise<Record<string, SigningKeyRef>> {
  const frame = await ws.rpc<SigningFrame>("signing.state", {});
  const out: Record<string, SigningKeyRef> = {};
  for (const key of frame.keys) {
    if (key.sourceID !== "environment") continue;
    const { fingerprint, label, sourceID } = key;
    await ws.rpc("signing.volunteer", {
      fingerprint,
      sourceID,
      volunteered: true,
    });
    out[label] = { fingerprint, holderID: frame.installation.id };
  }
  assertEquals(Object.keys(out).sort(), [
    "outside-key",
    "program-key",
    "project-key",
  ]);
  return out;
}

async function verifyPoolSigning(
  ws: WsClient,
  container: string,
  project: string,
  extra: string,
  projectID: string,
  program: string,
  keys: Record<string, SigningKeyRef>,
  keyDirectory: string,
) {
  const git = (...args: string[]) =>
    dockerPodman("exec", container, "git", ...args);
  const scope = { kind: "project", id: projectID };
  const check = async function check(path: string, key: SigningKeyRef) {
    assertStringIncludes(
      await git("-C", path, "log", "-1", "--format=%GF"),
      key.fingerprint,
    );
    await git("-C", path, "verify-commit", "HEAD");
  };
  const who = [
    "-c",
    "user.name=Signing Test",
    "-c",
    "user.email=sign@example.test",
  ];
  const containerID = await dockerPodman(
    "inspect",
    "--format",
    "{{.Id}}",
    container,
  );
  const commit = (path: string, subject: string) =>
    git("-C", path, ...who, "commit", "--allow-empty", "-m", subject);
  // Repo-local opt-in, with a signer path from a different machine. OTK must
  // use the live wrapper, and select a key even with no user.signingKey set.
  await signingGit(project, "config", "commit.gpgsign", "true");
  await signingGit(
    project,
    "config",
    "gpg.ssh.program",
    "/opt/1Password/op-ssh-sign",
  );
  await assertRejects(() =>
    signingGit(project, "config", "--local", "--get", "user.signingKey")
  );
  await git(
    "-C",
    project,
    ...who,
    "commit",
    "--allow-empty",
    "-m",
    "program signing key",
  );
  await check(project, keys["program-key"]);
  const choice = (label: string) =>
    Deno.readTextFile(join(keyDirectory, `${label}.pub`));
  await signingGit(
    project,
    "config",
    "user.signingKey",
    `key::${(await choice("project-key")).trim()}`,
  );
  await commit(project, "repo chooses the second allowed key");
  await check(project, keys["project-key"]);
  await signingGit(
    project,
    "config",
    "user.signingKey",
    (await choice("outside-key")).trim(),
  );
  await assertRejects(
    () => commit(project, "outside the allowed set"),
    Error,
    `Signing key ${
      keys["outside-key"].fingerprint
    } is not allowed by program ${program}`,
  );
  await signingGit(project, "config", "--unset", "user.signingKey");
  await ws.rpc("signing.set", { scope, key: keys["project-key"] });
  const worktree = join(extra, "linked");
  await git("-C", project, "worktree", "add", "--detach", worktree);
  const sub = join(worktree, "subdirectory");
  await Deno.mkdir(sub);
  await git(
    "-C",
    sub,
    ...who,
    "commit",
    "--allow-empty",
    "-m",
    "project override in linked worktree",
  );
  await check(worktree, keys["project-key"]);
  const unknown = join(extra, "unknown");
  await Deno.mkdir(unknown);
  await git("-C", unknown, "init", "-q");
  await assertRejects(
    () =>
      git(
        "-C",
        unknown,
        ...who,
        "commit",
        "-S",
        "--allow-empty",
        "-m",
        "unknown",
      ),
    Error,
    "Unknown signing checkout",
  );
  await ws.rpc("signing.volunteer", {
    fingerprint: keys["project-key"].fingerprint,
    sourceID: "environment",
    volunteered: false,
  });
  await assertRejects(
    () =>
      git("-C", project, ...who, "commit", "--allow-empty", "-m", "withdrawn"),
    Error,
    "no longer volunteered",
  );
  await ws.rpc("signing.set", { scope, key: "inherit" });
  await ws.rpc("signing.set", {
    scope: { kind: "program", id: program },
    key: "inherit",
  });
  await assertRejects(
    () =>
      git(
        "-C",
        project,
        ...who,
        "commit",
        "--allow-empty",
        "-m",
        "not selected",
      ),
    Error,
    `no OTK signing key selected for ${project}`,
  );
  await ws.rpc("signing.set", {
    scope: { kind: "program", id: program },
    key: keys["program-key"],
  });
  await commit(project, "sign after key is reselected");
  await check(project, keys["program-key"]);
  assertEquals(
    await dockerPodman("inspect", "--format", "{{.Id}}", container),
    containerID,
  );
}

function filePreimage(): string {
  const text = new TextEncoder();
  const bytes = [...text.encode("SSHSIG")];
  for (
    const field of [
      text.encode("file"),
      new Uint8Array(),
      text.encode("sha256"),
      new Uint8Array(32),
    ]
  ) {
    bytes.push(0, 0, 0, field.length, ...field);
  }
  return encodeBase64(Uint8Array.from(bytes));
}

async function expectHolderRefusal(holder: SidecarTest, key: SigningKeyRef) {
  const wire = await new WebSocketPeerTransport().dial(
    new URL(holder.url).host,
    AbortSignal.timeout(4000),
  );
  const watchdog = setTimeout(() => wire.close(), 8000);
  try {
    wire.send(
      JSON.stringify({
        t: "hello",
        version: peerVersion,
        id: crypto.randomUUID(),
        label: "Fixture peer",
      }),
    );
    assertEquals(decodePeerMessage((await wire.receive())!).t, "hello");
    for (const data of ["AA==", filePreimage()]) {
      const id = crypto.randomUUID();
      wire.send(JSON.stringify({ t: "sign", id, key, data, flags: 0 }));
      for (;;) {
        const text = await wire.receive();
        assert(text, "Holder closed without its signing refusal");
        const frame = decodePeerMessage(text);
        if (frame.t !== "signature") continue;
        assertEquals(frame, { t: "signature", id, signature: null });
        break;
      }
    }
  } finally {
    clearTimeout(watchdog);
    wire.close();
  }
}

async function verifyPeerSigning(
  native: OpencodeV2Test,
  recipient: SidecarTest,
  ws: WsClient,
  container: string,
  project: string,
  program: string,
  allowed: string,
  localKey: SigningKeyRef,
) {
  const root = join(native.root, "peer-signing");
  await Deno.mkdir(root);
  const sock = await fixtureSigningAgent(root);
  const holder = await SidecarTest.start(
    {
      root: native.root,
      directory: native.directory,
      db: native.db,
      url: native.url,
      kind: native.kind,
      discoveryEnv: { ...native.discoveryEnv, SSH_AUTH_SOCK: sock },
    },
    { server: { host: "127.0.0.1" } },
    { home: join(root, "home") },
  );
  assert(holder.port !== recipient.port);
  const client = new WsClient(holder.url);
  await client.connect(project);
  const key = (await fixtureSigningKeys(client))["program-key"];
  await Deno.writeTextFile(
    allowed,
    `sign@example.test ${await Deno.readTextFile(
      join(root, "program-key.pub"),
    )}`,
    { append: true },
  );
  const scope = { kind: "program", id: program };
  function state() {
    return ws.rpc<SigningFrame>("signing.state", {});
  }
  function selected(frame: SigningFrame) {
    return frame.pool.find((offer) =>
      offer.holderID === key.holderID && offer.fingerprint === key.fingerprint
    );
  }
  function git(...args: string[]) {
    return dockerPodman("exec", container, "git", "-C", project, ...args);
  }
  function commit(label: string) {
    return git(
      "-c",
      "user.name=Peer Test",
      "-c",
      "user.email=sign@example.test",
      "commit",
      "--allow-empty",
      "-m",
      label,
    );
  }
  try {
    const disabled = await fetch(`${recipient.url}/api/peer`);
    await disabled.body?.cancel();
    assertEquals(disabled.status, 404);
    await ws.rpc("signing.peers.accept", { accept: true });
    // Only the loopback-bound holder dials. The recipient never enrolls its address.
    await client.rpc("signing.peers.add", {
      address: new URL(recipient.url).host,
    });
    const connected = await waitFor(
      state,
      (frame) => selected(frame)?.online === true,
      10_000,
    );
    assertEquals(
      connected.peers?.find((peer) => peer.id === key.holderID)?.address,
      null,
    );
    await ws.rpc("signing.set", { scope, key });
    await commit("direct peer signature");
    assertEquals(await git("log", "-1", "--format=%GF"), key.fingerprint);
    await git("verify-commit", "HEAD");
    await expectHolderRefusal(holder, key);

    const volunteer = { fingerprint: key.fingerprint, sourceID: "environment" };
    await client.rpc("signing.volunteer", { ...volunteer, volunteered: false });
    await waitFor(state, (frame) => !selected(frame), 10_000);
    const head = await git("rev-parse", "HEAD");
    await assertRejects(
      () => commit("withdrawn peer key"),
      Error,
      "no longer volunteered",
    );
    await client.rpc("signing.volunteer", { ...volunteer, volunteered: true });
    await waitFor(state, (frame) => selected(frame)?.online === true, 10_000);
    await client.close();
    await holder.stop();
    await waitFor(state, (frame) => selected(frame)?.online === false, 15_000);
    await assertRejects(
      () => commit("offline peer"),
      Error,
      "signing key holder offline",
    );
    assertEquals(await git("rev-parse", "HEAD"), head);
  } finally {
    await client.close();
    await holder.stop();
    await ws.rpc("signing.set", { scope, key: localKey });
    await ws.rpc("signing.peers.accept", { accept: false });
  }
}

async function adapterReady(ws: WsClient, profileID: string, after = 0) {
  const frame = await ws.wait(function ready(value) {
    return ws.frames.indexOf(value) >= after && value.t === "harness" &&
      value.target?.profileID === profileID &&
      value.target?.status === "connected";
  });
  assert(frame.t === "harness" && frame.target);
  return frame.target;
}

function readPrompt(ws: WsClient, sessionID: string) {
  return ws.rpc<MessagePage>("session.messages", { sessionID });
}

const acpReply = "ACP end of turn";

function answered(page: MessagePage) {
  return JSON.stringify(page).includes(acpReply);
}

function startFixtureNative(hostModel: FakeLlm) {
  return nativeVersion.startsWith("1.")
    ? OpencodeTest.start(hostModel)
    : OpencodeV2Test.start(hostModel);
}

async function writeFixtureTemplate(
  templateFile: string,
  templateName: string,
  image: string,
  mounts: readonly string[],
  overlay: string,
  createNew = false,
) {
  const { claude: _claude, ...template } = SHIPPED_TEMPLATE;
  await Deno.writeTextFile(
    templateFile,
    stringify({
      ...template,
      image,
      name: templateName,
      mounts: [...mounts],
      shared: [],
      opencode_config: overlay,
    }).replace(
      /^mounts = .*$/m,
      `mounts = [${mounts.map((m) => JSON.stringify(m)).join(", ")}]`,
    ),
    createNew ? { createNew: true } : undefined,
  );
  return template;
}

function readPlaceEpoch(statePath: string, place: string) {
  using db = new DatabaseSync(join(statePath, "otk.db"), { readOnly: true });
  const row = db.prepare("SELECT epoch, marker FROM place_epochs WHERE place=?")
    .get(place);
  assert(row);
  return { epoch: Number(row.epoch), marker: String(row.marker) };
}

async function restartWithStoredHandle(input: {
  app: SidecarTest;
  place: string;
  instance: string;
  container: string;
}) {
  const before = readPlaceEpoch(input.app.statePath, input.place);
  const container = before.marker.split("@")[0];
  const call = { signal: AbortSignal.timeout(30_000) };
  const view = containerEnvironmentView({
    profile: { key: input.place, home: "/" },
    instance: input.instance,
    status() {
      return { container, epoch: before.epoch };
    },
  });
  const { handle } = await view.facets.process!.run(
    { argv: ["/bin/true"] },
    call,
  );
  const file = join(input.app.statePath, "test-place-handle");
  await Deno.writeTextFile(file, handle);
  await input.app.restart(async function offlineRestart() {
    await dockerPodman("restart", input.container);
    assertEquals(readPlaceEpoch(input.app.statePath, input.place), before);
  });
  const record = await waitFor(
    readPlaceEpoch.bind(undefined, input.app.statePath, input.place),
    function advanced(value) {
      return value.epoch > before.epoch;
    },
  );
  assertEquals(record.epoch, before.epoch + 1);
  const [inspected] = JSON.parse(
    await dockerPodman("inspect", input.container),
  );
  assertEquals(record.marker, `${inspected.Id}@${inspected.State.StartedAt}`);
  const next = containerEnvironmentView({
    profile: { key: input.place, home: "/" },
    instance: input.instance,
    status() {
      return { container, epoch: record.epoch };
    },
  });
  assertEquals(
    await next.facets.process!.state({
      handle: await Deno.readTextFile(file),
    }, call),
    { state: "stale" },
  );
}

function mixedCheckout(
  remembered: boolean,
  test: Deno.TestContext,
  adapterCase?: "present" | "missing" | "disabled" | "transcript" | "toggle",
): Promise<void> {
  return withResources("multi-harness docker lifetime", async () => {
    assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
    const links = await new Deno.Command("ip", {
      args: ["-o", "-4", "addr", "show", "scope", "global"],
    }).output();
    const lan = new TextDecoder().decode(links.stdout).match(
      /\binet (10\.\d+\.\d+\.\d+)\//,
    )?.[1];
    assert(lan);
    const hostModel = new FakeLlm(), model = new FakeLlm(lan);
    const native = await startFixtureNative(hostModel);
    const project = native.directory;
    // Native discovery has already captured its private state and DB. Both
    // Podman callers must use the guest's actual rootless store; this fixture
    // owns only its installation-labeled containers and profile directories.
    const environment = Deno.env.toObject();
    const home = environment.HOME!;
    native.discoveryEnv.HOME = home;
    native.discoveryEnv.XDG_DATA_HOME = environment.XDG_DATA_HOME ||
      join(home, ".local/share");
    const config = join(
      environment.XDG_CONFIG_HOME || join(home, ".config"),
      "otk/templates",
    );
    const shared = join(native.root, "container-config");
    await Deno.mkdir(config, { recursive: true });
    await Deno.mkdir(shared);
    const signing = join(native.root, "signing");
    await Deno.mkdir(signing);
    native.discoveryEnv.SSH_AUTH_SOCK = await fixtureSigningAgent(signing);
    const allowed = join(shared, "allowed_signers");
    await Deno.writeTextFile(
      allowed,
      (await Promise.all(
        ["program-key", "project-key"].map(async function principal(label) {
          return `sign@example.test ${await Deno.readTextFile(
            join(signing, `${label}.pub`),
          )}`;
        }),
      )).join(""),
    );
    const overlay = join(shared, "overlay.json");
    await Deno.writeTextFile(
      overlay,
      JSON.stringify({
        model: "fake/scripted",
        providers: {
          fake: {
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: {
              baseURL: `http://${lan}:${model.port}/v1`,
              apiKey: "fixture",
            },
            models: { scripted: { name: "scripted" } },
          },
        },
      }),
    );
    const baseTemplate = SHIPPED_TEMPLATE;
    let image: string = baseTemplate.image;
    if (
      adapterCase === "present" || adapterCase === "disabled" ||
      adapterCase === "transcript" || adapterCase === "toggle"
    ) {
      image = `localhost/otk-acp-test:${crypto.randomUUID()}`;
      const root = await tempDir("otk-acp-test-image-");
      const entry = composition.secondary.executable;
      await Deno.writeTextFile(join(root, entry), fakeAcp, { mode: 0o755 });
      await Deno.writeTextFile(
        join(root, "Containerfile"),
        `FROM ${baseTemplate.image}\nCOPY ${entry} /usr/local/bin/${entry}\n`,
      );
      await dockerPodman("build", "--tag", image, root);
      resources().defer(
        "remove the ACP test image",
        async function removeImage() {
          await dockerPodman("rmi", image);
        },
      );
    }
    const templateName = `many-${crypto.randomUUID()}`;
    const templateFile = join(config, `${templateName}.toml`);
    const template = await writeFixtureTemplate(
      templateFile,
      templateName,
      image,
      [project, shared],
      overlay,
      true,
    );
    resources().defer(
      "remove the test's unique template",
      () => Deno.remove(templateFile),
    );
    const app = await SidecarTest.start(
      native,
      {
        adapters: {
          override: adapterCase !== "toggle",
          enabled: [
            ...composition.hostKinds,
            ...(adapterCase === "disabled" ? [] : [composition.secondary.kind]),
          ],
        },
      },
      {
        container: true,
        async beforeStart(statePath) {
          if (adapterCase !== "toggle") return;
          const db = new OtkDb(statePath, [adapterSettingsMigrations], {
            busyms: 5000,
          });
          try {
            new AdapterSettingsStore(db).initialize(
              new Map(composition.hostKinds.map(function hostKind(kind) {
                return [kind, true];
              })),
              1,
            );
          } finally {
            await db.close();
          }
        },
      },
    );
    const install = createHash("sha256").update(app.statePath).digest("hex");
    const podman = dockerPodman;
    const containerIDs = async () =>
      (await podman(
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `label=otk.install=${install}`,
      )).split("\n").filter(Boolean);
    assertEquals(await containerIDs(), []);
    resources().defer("remove test-owned containers", async () => {
      await app.stop();
      const profiles = await recordedDockerProfiles(
        app.statePath,
        environment,
        () => {},
      );
      for (const id of await containerIDs()) {
        const labels = JSON.parse(
          await podman("inspect", "--format", "{{json .Config.Labels}}", id),
        );
        const profile = await loadDockerProfile(
          labels["otk.instance"],
          app.statePath,
          environment,
        );
        assertEquals(labels["otk.install"], profile.install);
        assertEquals(labels["otk.data"], profile.dataDir);
        await podman("rm", "-f", id);
      }
      assertEquals(await containerIDs(), []);
      for (const profile of profiles) {
        await Deno.remove(profile.dataDir, { recursive: true });
      }
    }, 30_000);
    const connect = async () => {
      const ws = new WsClient(app.url);
      await ws.connect(project);
      return ws;
    };
    let ws = await connect();
    const create = async (title: string) => {
      const result = await ws.rpc<ContentSession>("session.create", {
        directory: project,
        title,
      });
      const page = await ws.rpc<MessagePage>("session.messages", {
        sessionID: result.id,
      });
      assertEquals(page.session.id, result.id);
      return page.session;
    };
    const host = await create("Host root");
    assertEquals(host.owner, "host");
    const frame = await ws.wait((f) =>
      f.t === "projects.order" &&
      f.projects.some((item) => item.directories.includes(project))
    );
    assert(frame.t === "projects.order");
    const projectID = frame.projects.find((item) =>
      item.directories.includes(project)
    )!.id;
    const makeProgram = async (name: string) => {
      const { id } = await ws.rpc<{ id: string }>("programs.create", {
        name,
      });
      await ws.rpc("execution.set", {
        scope: { kind: "program", id },
        mode: "container",
        template: templateName,
      });
      return id;
    };
    const left = await makeProgram("Left"),
      right = await makeProgram("Right");
    const assign = (program: string) =>
      ws.rpc("programs.assign", { project: projectID, program });
    if (remembered) {
      const draft = "Keep this host draft after execution placement changes.";
      await ws.rpc("tasks.create", {
        directory: project,
        name: "Remembered host",
        sessions: [host.id],
      });
      await ws.rpc("sessions.opened", { sessionID: host.id, opened: true });
      await ws.rpc("layout.patch", {
        rightCollapsed: false,
        rightView: "sessions",
      });
      const seen = join(native.root, "remembered-browser-ready");
      const created = join(native.root, "remembered-container-ready");
      const deleteRequest = join(native.root, "remembered-delete-request");
      const deleted = join(native.root, "remembered-deleted");
      const child = new Deno.Command("node", {
        args: [
          fromFileUrl(new URL("./remembered-browser.mjs", import.meta.url)),
          app.url,
          project,
          host.id,
          draft,
          seen,
          created,
          deleteRequest,
          deleted,
        ],
        stdout: "inherit",
        stderr: "inherit",
        signal: AbortSignal.timeout(240_000),
      }).spawn();
      const done = child.status.then((status) => {
        assert(status.success, "Mixed-owner project browser failed");
      });
      try {
        await Promise.race([
          done.then(() => {
            throw new Error("Browser finished before the placement switch");
          }),
          waitFor(() => Deno.stat(seen), (entry) => entry.isFile),
        ]);
        await assign(left);
        const second = await create("Dev agents root");
        assert(second.owner && second.owner !== "host");
        await ws.rpc("sessions.opened", {
          sessionID: second.id,
          opened: true,
        });
        await Deno.writeTextFile(created, second.id);
        await Promise.race([
          done.then(() => {
            throw new Error("Browser finished before deletion");
          }),
          waitFor(() => Deno.stat(deleteRequest), (entry) => entry.isFile),
        ]);
        await ws.rpc("session.delete", { sessionID: host.id });
        await ws.rpc("layout.location", {
          sidecarId: "local",
          directory: project,
          sessionID: host.id,
        });
        assertEquals(
          await ws.rpc("navigation.default", {
            directory: project,
            preferred: host.id,
          }),
          { destination: second.id, remembered: "deleted" },
        );
        await Deno.writeTextFile(deleted, "deleted\n");
        await done;
      } finally {
        if (!(await Deno.stat(deleted).catch(() => undefined))) {
          try {
            child.kill();
          } catch { /* The browser already exited. */ }
        }
        await done.catch(() => {});
        await ws.close();
      }
      return;
    }
    await assign(left);
    const keys = await fixtureSigningKeys(ws);
    assertEquals(await containerIDs(), []);
    const [one, parallel] = await Promise.all([
      create("Left root"),
      create("Left parallel root"),
    ]);
    assert(one.owner && one.owner !== "host");
    assertEquals(parallel.owner, one.owner);
    assertEquals(one.ownerKind, "container-default");
    assertEquals(parallel.ownerKind, "container-default");
    assertEquals((await containerIDs()).length, 1);
    const oneName = `otk-oc-${one.owner}`;
    if (adapterCase === "disabled") {
      await ws.close();
      ws = await connect();
      const welcome = await ws.wait(function roster(value) {
        return value.t === "welcome";
      });
      assert(welcome.t === "welcome");
      assertEquals(
        welcome.roster?.instances.filter(function secondary(value) {
          return value.kind === composition.secondary.kind;
        }),
        [],
      );
      await ws.close();
      return;
    }
    if (adapterCase === "missing") {
      await ws.wait(function unavailableHere(value) {
        return value.t === "harness" && value.target?.place === one.owner &&
          value.target?.status === "unavailable" &&
          value.target.problem?.code === "dependency-missing" &&
          value.target.problem.text === composition.secondary.missingDependency;
      });
      assert(
        !ws.frames.some(function missingError(value) {
          return value.t === "error" && value.code === "dependency-missing";
        }),
      );
      const epoch = readPlaceEpoch(app.statePath, one.owner).epoch;
      await ws.wait(function publishedPlace(value) {
        return value.t === "programs" &&
          !!value.places?.some(function current(place) {
            return place.id === one.owner && place.kind === "container" &&
              place.status === "running" && place.epoch === epoch;
          });
      });
      await ws.close();
      return;
    }
    if (adapterCase === "transcript") {
      const adapter = await adapterReady(ws, one.owner);
      const createACP = async function createACP() {
        const { session } = await ws.rpc<{ session: ContentSession }>(
          "tasks.createSession",
          {
            directory: project,
            instance: adapter.id,
          },
        );
        assertEquals(session.owner, adapter.id);
        return session.id;
      };
      const live = await createACP(), dropped = await createACP();
      const script = new URL(
        "./contract-transcript-browser.mjs",
        import.meta.url,
      );
      const browser = await new Deno.Command("node", {
        args: [
          script.pathname,
          app.url,
          one.id,
          live,
          dropped,
          project,
          adapter.id,
        ],
        signal: AbortSignal.timeout(150_000),
        stdout: "inherit",
        stderr: "inherit",
      }).output();
      assert(
        browser.success,
        "Chromium observes the reporting adapter transcript",
      );
      await ws.close();
      await app.restart();
      ws = await connect();
      assertEquals((await adapterReady(ws, one.owner)).id, adapter.id);
      const page = await ws.rpc<MessagePage>("session.messages", {
        sessionID: dropped,
      });
      assert(
        JSON.stringify(page.items).includes("ACP unfinished disconnect tail"),
      );
      await ws.close();
      return;
    }
    if (adapterCase === "toggle") {
      const kind = composition.secondary.kind;
      const sidecarPID = app.process.pid;
      const [container] = await containerIDs();
      assert(container);
      const containerState = function containerState() {
        return podman(
          "inspect",
          "--format",
          "{{.State.Running}} {{.State.StartedAt}}",
          container,
        );
      };
      const running = await containerState();
      assert(running.startsWith("true "));
      const list = () =>
        ws.rpc<SessionListPage>("sessions.list", {
          directory: project,
          parentID: null,
        });
      const expectSetting = async function expectSetting(enabled: boolean) {
        const { items } = await ws.rpc<AdapterSettingsSnapshot>(
          "adapters.list",
          {},
        );
        const setting = items.find((row) => row.kind === kind);
        assert(setting);
        assertEquals([setting.enabled, setting.applied], [enabled, enabled]);
      };
      await expectSetting(false);
      const firstEnable = ws.frames.length;
      await ws.rpc("adapters.set", { kind, enabled: true });
      await expectSetting(true);
      const adapter = await adapterReady(ws, one.owner, firstEnable);
      const { session } = await ws.rpc<{ session: ContentSession }>(
        "tasks.createSession",
        {
          directory: project,
          instance: adapter.id,
        },
      );
      await ws.rpc("session.prompt", {
        sessionID: session.id,
        mode: "normal",
        parts: [{ kind: "text", text: "Persistent ACP session" }],
      });
      await waitFor(
        readPrompt.bind(undefined, ws, session.id),
        answered,
        10_000,
      );
      await ws.rpc("sessions.acknowledge", {
        scope: "subtree",
        sessionID: session.id,
      });
      const disable = ws.frames.length;
      try {
        await ws.rpc("adapters.set", { kind, enabled: false });
      } catch (cause) {
        if (
          !(cause instanceof RequestFailure) ||
          cause.failure.code !== "adapter.unproven"
        ) throw cause;
        // The reply was read, but the adapter may not be able to prove idle.
        await ws.rpc("adapters.set", { kind, enabled: false, force: true });
      }
      await expectSetting(false);
      await ws.wait(function removed(frame) {
        return ws.frames.indexOf(frame) >= disable && frame.t === "harness" &&
          !!frame.roster &&
          !frame.roster.instances.some((row) => row.id === adapter.id);
      });
      await waitFor(list, function primaryListed(page) {
        return page.items.some(function matches(row) {
          return row.id === one.id;
        });
      });
      assert(
        !(await list()).items.some(function matches(row) {
          return row.id === session.id;
        }),
      );
      const reenable = ws.frames.length;
      await ws.rpc("adapters.set", { kind, enabled: true });
      await expectSetting(true);
      assertEquals(
        (await adapterReady(ws, one.owner, reenable)).id,
        adapter.id,
      );
      const restored = await waitFor(
        readPrompt.bind(undefined, ws, session.id),
        answered,
        10_000,
      );
      assertEquals(restored.session.id, session.id);
      assertEquals(app.process.pid, sidecarPID);
      assertEquals(await containerIDs(), [container]);
      assertEquals(await containerState(), running);
      await ws.close();
      return;
    }
    if (adapterCase === "present") {
      const adapter = await adapterReady(ws, one.owner);
      const { session } = await ws.rpc<{ session: ContentSession }>(
        "tasks.createSession",
        { directory: project, instance: adapter.id },
      );
      assertEquals(session.owner, adapter.id);
      ws.send({ t: "subscribe", sessionID: session.id });
      const beforePrompt = ws.frames.length;
      await ws.rpc("session.prompt", {
        sessionID: session.id,
        mode: "normal",
        parts: [{ kind: "text", text: "ACP test prompt" }],
      });
      assert(
        await test.step("subscriber receives the fake ACP reply before any transcript read", async function liveReply() {
          await ws.wait(function carriesReply(frame) {
            return frame.t === "content" && frame.sessionID === session.id &&
              ws.frames.indexOf(frame) >= beforePrompt &&
              JSON.stringify(frame.event).includes(acpReply);
          }, 10_000);
        }),
      );
      await waitFor(
        readPrompt.bind(undefined, ws, session.id),
        answered,
        10_000,
      );
      await ws.close();
      await app.restart();
      ws = await connect();
      assertEquals((await adapterReady(ws, one.owner)).id, adapter.id);
      await waitFor(
        readPrompt.bind(undefined, ws, session.id),
        answered,
        10_000,
      );
      const old = await ws.rpc<MessagePage>("session.messages", {
        sessionID: one.id,
      });
      assertEquals(old.session.owner, one.owner);
      const after = ws.frames.length;
      await podman("restart", oneName);
      const detached = await ws.wait(function retired(value) {
        return ws.frames.indexOf(value) >= after && value.t === "harness" &&
          value.target?.id === adapter.id &&
          value.target?.status === "reconnecting";
      });
      assertEquals(
        (await adapterReady(ws, one.owner, ws.frames.indexOf(detached) + 1)).id,
        adapter.id,
      );
      await waitFor(
        readPrompt.bind(undefined, ws, session.id),
        answered,
        10_000,
      );
      await ws.close();
      await restartWithStoredHandle({
        app,
        place: one.owner,
        instance: adapter.id,
        container: oneName,
      });
      ws = await connect();
      assertEquals((await adapterReady(ws, one.owner)).id, adapter.id);
      const fresh = await ws.rpc<{ session: ContentSession }>(
        "tasks.createSession",
        { directory: project, instance: adapter.id },
      );
      assertEquals(fresh.session.owner, adapter.id);
      await ws.rpc("session.prompt", {
        sessionID: fresh.session.id,
        mode: "normal",
        parts: [{ kind: "text", text: "ACP after offline container restart" }],
      });
      await waitFor(
        readPrompt.bind(undefined, ws, fresh.session.id),
        answered,
        10_000,
      );
      await ws.close();
      return;
    }
    assertEquals(
      await podman("exec", oneName, "git", "config", "gpg.ssh.program"),
      join(home, ".local/bin/git-ssh-sign"),
    );
    await podman(
      "exec",
      oneName,
      "test",
      "-x",
      join(home, ".local/bin/git-ssh-sign"),
    );
    await assertRejects(() =>
      podman("exec", oneName, "test", "-e", "/opt/1Password/op-ssh-sign")
    );
    for (const key of ["commit.gpgsign", "tag.gpgsign"]) {
      await assertRejects(() =>
        podman("exec", oneName, "git", "config", "--get", key)
      );
    }
    await ws.rpc("signing.set", {
      scope: { kind: "program", id: left },
      key: {
        ...keys["program-key"],
        allowed: [keys["program-key"], keys["project-key"]],
      },
    });
    // Keep signing independently observable if the unrelated browser check fails.
    assert(
      await test.step("Git signing uses live project policy and fails closed", async () => {
        await signingGit(project, "init", "-q");
        await signingGit(
          project,
          "config",
          "gpg.ssh.allowedSignersFile",
          allowed,
        );
        await verifyPoolSigning(
          ws,
          oneName,
          project,
          shared,
          projectID,
          left,
          keys,
          signing,
        );
      }),
    );
    assert(
      await test.step("A loopback holder signs for a different OTK's container", async function () {
        assert(native instanceof OpencodeV2Test, "Peer signing requires V2");
        await verifyPeerSigning(
          native,
          app,
          ws,
          oneName,
          project,
          left,
          allowed,
          keys["program-key"],
        );
      }),
    );
    const prompt = (sessionID: string, token: string) =>
      ws.rpc("session.prompt", {
        sessionID,
        mode: "normal",
        parts: [{ kind: "text", text: token }],
        model: { provider: "fake", model: "scripted" },
      });
    const transcript = (sessionID: string, token: string) =>
      waitFor(
        () => ws.rpc<MessagePage>("session.messages", { sessionID }),
        ({ items }) => JSON.stringify(items).includes(token),
        60_000,
      );
    model.queue({
      forPrompt: "moving project",
      chunks: ["left-finished"],
      delay: 4000,
    });
    await prompt(one.id, "moving project");
    await waitFor(() => model.active, (n) => n > 0, 30_000);
    await assign(right);
    const two = await create("Right root");
    assert(two.owner && two.owner !== "host" && two.owner !== one.owner);
    assertEquals(two.ownerKind, "container-default");
    const twoName = `otk-oc-${two.owner}`;
    await assertRejects(() =>
      podman("exec", twoName, "test", "-e", "/opt/1Password/op-ssh-sign")
    );
    await podman("exec", twoName, "test", "-x", "/usr/local/bin/otk-git-sign");
    assertEquals(
      await podman("exec", twoName, "git", "config", "gpg.ssh.program"),
      join(home, ".local/bin/git-ssh-sign"),
    );
    await transcript(one.id, "left-finished");
    model.queue({ forPrompt: "right prompt", chunks: ["right-finished"] });
    hostModel.queue({ forPrompt: "host prompt", chunks: ["host-finished"] });
    await prompt(two.id, "right prompt");
    await prompt(host.id, "host prompt");
    await transcript(two.id, "right-finished");
    await transcript(host.id, "host-finished");
    const oneTerminal = await verifyTerminal(
      app.url,
      ws,
      one.id,
      project,
      `otk-oc-${one.owner}`,
    );
    const twoTerminal = await verifyTerminal(
      app.url,
      ws,
      two.id,
      project,
      `otk-oc-${two.owner}`,
    );
    assertEquals(oneTerminal.instance, one.owner);
    assertEquals(twoTerminal.instance, two.owner);
    assert(
      !(await ws.rpc<TerminalInfo[]>("terminal.list", { sessionID: one.id }))
        .some(({ id }) => id === twoTerminal.id),
    );
    const started = (id: string) =>
      podman("inspect", "--format", "{{.Id}} {{.State.StartedAt}}", id);
    const leftBefore = await started(`otk-oc-${one.owner}`);
    const rightBefore = await started(`otk-oc-${two.owner}`);
    await podman("kill", `otk-oc-${one.owner}`);
    await transcript(two.id, "right-finished");
    await transcript(host.id, "host-finished");
    await waitFor(
      () => started(`otk-oc-${one.owner}`),
      (value) => value !== leftBefore,
      30_000,
    );
    await transcript(one.id, "left-finished");
    assertEquals(await started(`otk-oc-${two.owner}`), rightBefore);
    const containerStarts = async () =>
      (await Promise.all((await containerIDs()).map(started))).sort();
    const before = await containerStarts();
    const wrapperPath = ".local/bin/git-ssh-sign";
    const rightScope = { kind: "program", id: right };
    const programKey = keys["program-key"];
    const pub = (await Deno.readTextFile(join(signing, "program-key.pub")))
      .trim();
    const rightGit = (...args: string[]) =>
      podman(
        "exec",
        twoName,
        "git",
        "-C",
        project,
        "-c",
        "gpg.format=ssh",
        ...args,
      );
    async function signWithLiveWrapper(message: string) {
      await rightGit(
        "-c",
        `gpg.ssh.program=${join(home, wrapperPath)}`,
        "-c",
        `user.signingKey=key::${pub}`,
        "-c",
        "user.name=Signing Test",
        "-c",
        "user.email=sign@example.test",
        "commit",
        "-S",
        "--allow-empty",
        "-m",
        message,
      );
      assertEquals(
        await rightGit("log", "-1", "--format=%GF %s"),
        `${programKey.fingerprint} ${message}`,
      );
      await rightGit("verify-commit", "HEAD");
    }
    assert(
      await test.step("Right signs with a key selected after container launch", async () => {
        assertEquals(
          await rightGit("config", "--get", "gpg.ssh.program"),
          join(home, wrapperPath),
        );
        await ws.rpc("signing.set", { scope: rightScope, key: programKey });
        await signWithLiveWrapper("live wrapper before sidecar restart");
        assertEquals(await containerStarts(), before);
      }),
    );
    const wrappers = await Promise.all(
      [one.owner, two.owner].map(async (id) => {
        const profile = await loadDockerProfile(id, app.statePath, environment);
        const { activeServiceFile, home: privateHome } = dockerPaths(
          dockerConfigForProfile(profile, environment),
        );
        const wrapper = join(privateHome, wrapperPath);
        return {
          activeServiceFile,
          privateHome,
          wrapper,
          bytes: await Deno.readFile(wrapper),
        };
      }),
    );
    await ws.close();
    await app.restart(async () => {
      assertEquals(app.process.exitCode, 0, app.log);
      for (
        const { activeServiceFile, privateHome, wrapper, bytes } of wrappers
      ) {
        const stat = await Deno.lstat(wrapper);
        assert(stat.isFile && (stat.mode! & 0o100) !== 0, wrapper);
        assertEquals(await Deno.readFile(wrapper), bytes);
        assert(
          (await Deno.lstat(join(privateHome, ".local/share/otk-signing")))
            .isDirectory,
        );
        // Detach preserves the files. Remove the wrapper ourselves to test repair.
        await Deno.remove(wrapper);
        await assertRejects(
          () => Deno.stat(activeServiceFile),
          Deno.errors.NotFound,
        );
      }
      assertEquals(await containerStarts(), before);
    });
    ws = await connect();
    assertEquals(await containerStarts(), before);
    assert(
      await test.step("Right signs with the retained key after sidecar restart", async () => {
        // The initial welcome can arrive before the live signer is reattached.
        await ws.wait((frame) =>
          (frame.t === "welcome" &&
            frame.roster?.instances.some(({ id, container }) =>
              id === two.owner && container?.status === "running"
            )) ||
          (frame.t === "harness" &&
            frame.target?.container?.status === "running" &&
            frame.target.id === two.owner)
        );
        await signWithLiveWrapper("live wrapper after sidecar restart");
        assertEquals(await containerStarts(), before);
        await ws.rpc("signing.set", { scope: rightScope, key: "inherit" });
      }),
    );
    await transcript(one.id, "left-finished");
    await transcript(two.id, "right-finished");
    await transcript(host.id, "host-finished");
    assertEquals(
      (await ws.rpc<MessagePage>("session.messages", { sessionID: one.id }))
        .session.ownerKind,
      "container-default",
    );
    const task = await ws.rpc<TaskRecord>("tasks.create", {
      directory: project,
      name: "Container startup",
      sessions: [host.id],
    });
    await ws.rpc("execution.set", {
      scope: { kind: "project", id: projectID },
      mode: "container",
      template: templateName,
    });
    assertEquals((await containerIDs()).length, 2);
    await ws.rpc("layout.patch", {
      leftCollapsed: false,
      rightCollapsed: false,
      rightView: "sessions",
    });
    const browser = await new Deno.Command("node", {
      args: [
        fromFileUrl(new URL("./execution-browser.mjs", import.meta.url)),
        app.url,
        host.id,
        task.id,
        templateName,
        projectID,
        two.id,
        template.label,
      ],
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    assert(
      browser.success,
      "A real browser must open the waiting container session",
    );
    const [after] =
      (await ws.rpc<TaskRecord[]>("tasks.list", { directory: project }))
        .filter(({ id }) => id === task.id);
    assertEquals(after.sessions[0], host.id);
    assertEquals(after.sessions.length, 2);
    assertEquals((await containerIDs()).length, 3);
    assert(
      await test.step("Template and instance path edits keep their own pending launch recipes", async () => {
        const source = await Deno.readTextFile(templateFile);
        const builds = join(home, "Builds");
        await Deno.mkdir(builds);
        resources().defer("remove isolated Builds witness", () =>
          Deno.remove(builds, { recursive: true }));
        const marker = join(builds, "container-paths-test");
        await Deno.writeTextFile(marker, "Builds mounted");
        const fixtureLogin = join(home, ".container-paths-test-login");
        await podman(
          "exec",
          oneName,
          "sh",
          "-c",
          'printf "private login" > "$1"',
          "_",
          fixtureLogin,
        );
        const oldRevision = createHash("sha256").update(source).digest("hex");
        const edited = await ws.rpc<{ revision: string }>(
          "templates.paths.edit",
          {
            template: templateName,
            field: "mounts",
            add: ["~/Builds"],
            revision: oldRevision,
          },
        );
        assert(edited.revision !== oldRevision);
        assertEquals(
          await Deno.readTextFile(templateFile),
          source.replace(/^mounts = \[(.*)\]$/m, 'mounts = [$1, "~/Builds"]'),
        );
        const pending = (ids: readonly string[], delta: string) =>
          ws.wait((f) =>
            f.t === "programs" && ids.every((id) =>
              f.profiles?.find((row) =>
                row.key === id
              )?.templateChanged?.includes(delta)
            )
          );
        await pending([one.owner!, two.owner!], "+ mount ~/Builds");
        await assertRejects(
          () =>
            ws.rpc("templates.paths.edit", {
              template: templateName,
              field: "mounts",
              remove: ["~/Builds"],
              revision: oldRevision,
            }),
          Error,
          "changed on disk",
        );
        const apply = (id: string) =>
          ws.rpc("programs.container.applyTemplate", { instance: id });
        await apply(one.owner!);
        assertEquals(
          await podman("exec", oneName, "cat", marker),
          "Builds mounted",
        );
        assertEquals(
          await podman("exec", oneName, "cat", fixtureLogin),
          "private login",
        );
        await transcript(one.id, "left-finished");
        await assertRejects(() =>
          podman("exec", twoName, "test", "-f", marker)
        );
        await apply(two.owner!);
        const add = (instance: string, path: string) =>
          ws.rpc("execution.paths.edit", {
            instance,
            field: "shared",
            add: [path],
          });
        const extra = join(native.root, "only-left");
        await Deno.mkdir(extra);
        const pathLabel = (path: string) =>
          path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
        await add(one.owner!, extra);
        await pending([one.owner!], `+ shared mount ${pathLabel(extra)}`);
        await ws.rpc("execution.paths.edit", {
          instance: two.owner,
          field: "mounts",
          remove: ["~/Builds"],
        });
        const removed = await ws.wait((f) =>
          f.t === "programs" && f.profiles?.find((row) =>
              row.key === two.owner
            )?.effectivePaths?.some((entry) =>
              entry.path === "~/Builds" && entry.removedFromTemplate
            ) === true
        );
        assert(removed.t === "programs");
        assertEquals(
          removed.profiles?.find((row) =>
            row.key === two.owner
          )
            ?.templateChanged,
          ["- mount ~/Builds"],
        );
        assert(
          removed.profiles?.find((row) => row.key === one.owner)
            ?.templateChanged?.includes(`+ shared mount ${pathLabel(extra)}`),
        );

        const nextTemplate = `${templateName}-next`;
        const nextFile = join(config, `${nextTemplate}.toml`);
        await Deno.writeTextFile(
          nextFile,
          (await Deno.readTextFile(templateFile)).replaceAll(
            templateName,
            nextTemplate,
          ),
          { createNew: true },
        );
        resources().defer(
          "remove the switch template",
          () => Deno.remove(nextFile),
        );
        const nextRevision = createHash("sha256").update(
          await Deno.readFile(nextFile),
        ).digest("hex");
        const defaultDir = join(native.root, "pending-default");
        const late = join(native.root, "retained-only");
        await Deno.mkdir(defaultDir);
        await Deno.mkdir(late);
        await ws.rpc("templates.paths.edit", {
          template: nextTemplate,
          field: "shared",
          add: [],
          remove: [late],
          revision: nextRevision,
        });
        const scope = { kind: "program", id: left };
        await ws.rpc("execution.set", {
          scope,
          mode: "container",
          template: nextTemplate,
        });
        await ws.rpc("execution.paths.edit", {
          scope,
          field: "shared",
          add: [defaultDir],
        });
        await ws.rpc("programs.container.start", { scope });
        const next = await ws.wait((f) =>
          f.t === "programs" && f.profiles?.some((row) =>
              row.template === nextTemplate && row.status === "running" &&
              row.effectivePaths?.some((entry) => entry.path === defaultDir)
            ) === true
        );
        assert(next.t === "programs");
        const active = next.profiles!.find((row) =>
          row.template === nextTemplate
        )!;
        const activeName = `otk-oc-${active.key}`;
        for (const path of [extra, defaultDir]) {
          await podman(
            "exec",
            activeName,
            "test",
            "-d",
            path,
          );
        }
        await add(one.owner!, late);
        const retained = await pending(
          [one.owner!],
          `+ shared mount ${pathLabel(late)}`,
        );
        assert(retained.t === "programs");
        assertEquals(
          retained.profiles!.find((row) => row.key === active.key)
            ?.templateChanged,
          undefined,
        );
      }),
    );
    await ws.close();
  });
}

Deno.test(
  "One OTK serves host and two container programs on one checkout",
  (test) => mixedCheckout(false, test),
);

Deno.test(
  "one running profile hosts the default and a fake ACP adapter across restart",
  function adapterRoundTrip(test) {
    return mixedCheckout(false, test, "present");
  },
);

Deno.test(
  "reporting ACP transcript reaches Chromium live, survives a held revisit, and recovers on next start",
  function reportedTranscriptBrowser(test) {
    return mixedCheckout(false, test, "transcript");
  },
);

Deno.test(
  "the container adapter returns the same session after toggling live",
  function adapterToggle(test) {
    return mixedCheckout(false, test, "toggle");
  },
);

Deno.test(
  "one running profile reports the missing adapter dependency",
  function unavailableAdapter(test) {
    return mixedCheckout(false, test, "missing");
  },
);

Deno.test(
  "one running profile does not register a disabled adapter kind",
  function disabledAdapter(test) {
    return mixedCheckout(false, test, "disabled");
  },
);
Deno.test(
  "Remembered host session survives changing the program execution instance",
  (test) => mixedCheckout(true, test),
);

Deno.test("Providers sign in over real callbacks in isolated Podman and host mode", () =>
  withResources("provider relay browser", verifyProviderRelay));

Deno.test("Claude Agent signs in through the selected container's own terminal", () =>
  withResources("external provider browser", verifyExternalProvider));

Deno.test("container place streams all bytes without publishing process env in Podman metadata", function verifyPrivateByteStream() {
  return withResources(
    "container place byte stream",
    async function verifyPipe() {
      assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
      const name = `otk-place-test-${crypto.randomUUID()}`;
      const container = await dockerPodman(
        "run",
        "-d",
        "--name",
        name,
        SHIPPED_TEMPLATE.image,
        "sleep",
        "infinity",
      );
      resources().defer(
        "remove byte stream container",
        async function removeFixture() {
          await dockerPodman("rm", "-f", "--time=0", container);
        },
      );
      const process = containerEnvironmentView({
        profile: { key: name, home: "/root" },
        status() {
          return { container, epoch: 1 };
        },
      }).facets.process!;
      const sentinel = crypto.randomUUID();
      const { stdin, stdout, stderr } = await process.pipe!({
        argv: [
          "python3",
          "-c",
          "import os, sys; print(os.environ['OTK_PLACE_SENTINEL'], flush=True); sys.stdout.buffer.write(sys.stdin.buffer.read())",
        ],
        env: { OTK_PLACE_SENTINEL: sentinel },
        cwd: "/",
      }, { signal: AbortSignal.timeout(30_000) });
      const received = new Response(stdout).arrayBuffer();
      const diagnostics = new Response(stderr).text();
      const payload = new Uint8Array(256);
      for (let byte = 0; byte < payload.length; byte++) payload[byte] = byte;
      try {
        const inspect = await dockerPodman("inspect", container);
        const [record] = JSON.parse(inspect);
        assert(!inspect.includes(sentinel));
        assertEquals(record.ExecIDs?.length, 1);
        const [execID] = record.ExecIDs;
        const graphRoot = await dockerPodman(
          "info",
          "--format",
          "{{.Store.GraphRoot}}",
        );
        const decoder = new TextDecoder();
        let found = false;
        for (const state of [graphRoot, join(graphRoot, "libpod")]) {
          for await (const file of Deno.readDir(state)) {
            if (
              !file.isFile ||
              !/^(?:db\.sql(?:-wal)?|bolt_state\.db)$/.test(file.name)
            ) continue;
            const data = decoder.decode(
              await Deno.readFile(join(state, file.name)),
            );
            found ||= data.includes(execID);
            assert(
              !data.includes(sentinel),
              "exec metadata contained the environment sentinel",
            );
          }
        }
        assert(
          found,
          "expected the live exec session in the runtime's state files",
        );
      } finally {
        const writer = stdin.getWriter();
        await writer.write(payload);
        await writer.close();
      }
      const bytes = new Uint8Array(await received);
      const expected = new TextEncoder().encode(`${sentinel}\n`);
      assertEquals(bytes.slice(0, expected.length), expected);
      assertEquals(bytes.slice(expected.length), payload);
      assertEquals(await diagnostics, "");
    },
  );
});

Deno.test("Saved Other container policy and passive views do not run Podman containers", () =>
  withResources("passive startup with saved Other policy", async () => {
    const project = await tempDir("passive-container-policy-");
    const before = new Date().toISOString();
    // One enabled Other row, with no launch/profile history, as in the
    // settings replay. No create, resume, or Start intent is sent here.
    const { app, list } = await dockerSidecar(
      new FakeLlm(),
      project,
      true,
      false,
    );
    const ws = new WsClient(app.url);
    await ws.connect(project);
    assertEquals(
      (await fetch(app.url + "/api/health").then((r) => r.json())).ok,
      true,
    );
    const settings = await ws.rpc<{ desired: { mode: string } }>(
      "execution.get",
      { scope: { kind: "other", id: "other" } },
    );
    assertEquals(settings.desired.mode, "container");
    await ws.close();
    const events = await dockerPodman(
      "events",
      "--stream=false",
      "--since",
      before,
      "--filter",
      "type=container",
      "--filter",
      "label=otk.instance",
      "--filter",
      "event=create",
      "--format",
      "{{.ID}}",
    );
    assertEquals(events, "", "Passive startup must not execute podman run");
    assertEquals(await list(), "");
    console.log(
      "Saved Other container policy, welcome and passive reads: 0 Podman container creations",
    );
  }));

Deno.test("container place abort sends TERM and kills a child that ignores it", function verifyContainerAbort() {
  return withResources(
    "container place abort",
    async function verifyTermAndKill() {
      assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
      const key = `otk-place-abort-${crypto.randomUUID()}`;
      const container = await dockerPodman(
        "run",
        "-d",
        "--name",
        key,
        SHIPPED_TEMPLATE.image,
        "sleep",
        "infinity",
      );
      resources().defer(
        "remove abort container",
        async function removeFixture() {
          await dockerPodman("rm", "-f", "--time=0", container);
        },
      );
      const process = containerEnvironmentView({
        profile: { key, home: "/root" },
        status() {
          return { container, epoch: 1 };
        },
      }).facets.process!;
      for (const ignore of [false, true]) {
        const controller = new AbortController();
        const attached = await process.pipe!({
          argv: [
            "python3",
            "-c",
            [
              "import signal",
              "def term(*_):",
              "    print('TERM received', flush=True)",
              ignore ? "    return" : "    raise SystemExit()",
              "signal.signal(signal.SIGTERM, term)",
              "print('ready', flush=True)",
              "while True: signal.pause()",
            ].join("\n"),
          ],
          cwd: "/",
        }, { signal: controller.signal });
        const diagnostics = new Response(attached.stderr).text();
        const stdout = attached.stdout.getReader();
        try {
          assertEquals(
            new TextDecoder().decode((await stdout.read()).value),
            "ready\n",
          );
        } finally {
          controller.abort();
        }
        await waitFor(
          function state() {
            return process.state({ handle: attached.handle }, {
              signal: AbortSignal.timeout(2_000),
            });
          },
          function exited(value) {
            return value.state === "exited";
          },
          12_000,
        );
        assertEquals(
          new TextDecoder().decode((await stdout.read()).value),
          "TERM received\n",
        );
        assertEquals((await stdout.read()).done, true);
        stdout.releaseLock();
        if (!ignore) assertEquals(await diagnostics, "");
        else await diagnostics;
      }
    },
  );
});

Deno.test("Two profiles from one template launch together on distinct published ports", () =>
  withResources("parallel Docker profiles", async () => {
    assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
    const root = await tempDir("parallel-profiles-");
    const state = join(root, "state");
    const project = join(root, "project");
    await Deno.mkdir(project);
    const env = { HOME: Deno.env.get("HOME"), XDG_DATA_HOME: root };
    const template = { ...SHIPPED_TEMPLATE, mounts: [project], shared: [] };
    const profiles = await Promise.all(
      ["left", "right"].map((id) =>
        createDockerProfile(template, { kind: "program", id }, 1, state, env)
      ),
    );
    const cache = join(root, "otk/releases/2.5.1-2.1.323");
    resources().defer("make the fixture cache removable", async () => {
      try {
        await Deno.chmod(cache, 0o700);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    });
    const configs = profiles.map((profile) =>
      dockerConfigForProfile(profile, env)
    );
    const names = profiles.map(({ key }) => `otk-oc-${key}`);
    const uncalled = () => {
      throw new Error("Unexpected stock harness call");
    };
    const harnesses = configs.map((config) =>
      createDockerHarness({
        config,
        statePath: state,
        makeInner: () => ({
          core: {
            kind: "stock",
            version: "2.5.1",
            start: () => Promise.resolve(),
            stop: () => Promise.resolve(),
            subscriptions: uncalled,
            identities: uncalled,
            getSession: uncalled,
            listSessions: uncalled,
            listChildren: uncalled,
            listMessages: uncalled,
            createSession: uncalled,
          },
          capabilities: {},
        }),
      })
    );
    resources().defer(
      "detach and remove the two owned fixture containers",
      async () => {
        try {
          await Promise.all(harnesses.map((harness) => harness.core.stop()));
        } finally {
          await Promise.all(
            names.map((name) => dockerPodman("rm", "-f", "--ignore", name)),
          );
        }
      },
      20_000,
    );
    const starts = await Promise.allSettled(
      harnesses.map((harness) => harness.core.start({} as HarnessSink)),
    );
    for (const start of starts) {
      if (start.status === "rejected") throw start.reason;
    }
    const ports = await Promise.all(profiles.map(async (profile, i) => {
      const paths = dockerPaths(configs[i]);
      const service = JSON.parse(
        await Deno.readTextFile(paths.activeServiceFile),
      );
      const name = names[i];
      const container = JSON.parse(await dockerPodman("inspect", name))[0];
      const endpoint = await dockerPodman("port", name, "4096/tcp");
      assertEquals(service.url, `http://${endpoint}`);
      assertEquals(container.Config.Labels["otk.install"], profile.install);
      assertEquals(container.Config.Labels["otk.instance"], profile.key);
      assertEquals(
        container.Mounts.find((mount: { Destination: string }) =>
          mount.Destination === env.HOME
        ).Source,
        paths.home,
      );
      assertEquals(
        container.Mounts.find((mount: { Destination: string }) =>
          mount.Destination === "/usr/local/lib/otk/opencode"
        ).Source,
        join(cache, "opencode"),
      );
      assertEquals(
        (await fetch(`${service.url}/api/info`, {
          headers: {
            authorization: `Basic ${btoa(`opencode:${service.password}`)}`,
          },
        }).then((response) => response.json())).version,
        "2.5.1",
      );
      assertEquals(
        JSON.parse(
          await dockerPodman(
            "exec",
            name,
            "opencode",
            "api",
            "get",
            "/api/info",
          ),
        ).pid,
        service.pid,
      );
      console.log(
        `Profile ${profile.key}: authenticated API on ${endpoint}, private home and shared release verified`,
      );
      return endpoint;
    }));
    assert(ports[0] !== ports[1]);
  }));

async function assertOwner(path: string, uid: number) {
  const stat = await Deno.lstat(path);
  assertEquals(stat.uid, uid, `Unexpected owner of ${path}`);
  if (stat.isDirectory) {
    for await (const entry of Deno.readDir(path)) {
      await assertOwner(join(path, entry.name), uid);
    }
  }
}

function otherStatus(frame: ServerFrame): ProgramContainerStatus | undefined {
  if (frame.t === "programs") return frame.containerSettings?.status;
  if (frame.t === "welcome") {
    return frame.roster?.instances.find(({ id }) => id === "other")
      ?.container?.status;
  }
  if (frame.t === "harness" && frame.target?.id === "other") {
    return frame.target.container?.status;
  }
}

Deno.test("Docker Start waits for the agent after Stop", () =>
  withResources("Docker Stop then Start", async () => {
    const workspaces = join(Deno.env.get("HOME")!, "Projects");
    await Deno.mkdir(workspaces, { recursive: true });
    const project = await Deno.makeTempDir({
      dir: workspaces,
      prefix: "otk-stop-start-",
    });
    resources().defer(
      "remove Stop/Start checkout",
      () => Deno.remove(project, { recursive: true }),
    );
    const { app } = await dockerSidecar(new FakeLlm(), project);
    const ws = new WsClient(app.url);
    await ws.connect(project);
    const target = { instance: "other" };
    for (const waitForStopped of [false, true]) {
      const beforeStop = ws.frames.length;
      assertEquals(await ws.rpc("programs.container.stop", target), true);
      if (waitForStopped) {
        await waitFor(
          () =>
            ws.frames.slice(beforeStop).some((frame) =>
              frame.t === "programs" &&
              frame.profiles?.some((profile) =>
                profile.instance === target.instance &&
                profile.status === "stopped" && profile.controls
              )
            ),
          Boolean,
        );
      }
      const beforeStart = ws.frames.length;
      assertEquals(await ws.rpc("programs.container.start", target), true);
      const frames = ws.frames.slice(beforeStart);
      const result = frames.findIndex((frame) => frame.t === "request.result");
      assert(result >= 0);
      // Require the connected publication before Start's result, not after it.
      const serving = frames.slice(0, result).findLast((frame) =>
        frame.t === "harness" && frame.target?.id === target.instance
      );
      assert(serving?.t === "harness");
      assertEquals(serving.target?.status, "connected");
      assertEquals(serving.target?.container?.status, "running");
    }
  }));

Deno.test("Docker V2 reattach retries temporary registration failure after OTK restart", () =>
  withResources("Docker V2 registration across OTK restart", async () => {
    assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
    const workspaces = join(Deno.env.get("HOME")!, "Projects");
    await Deno.mkdir(workspaces, { recursive: true });
    const project = await Deno.makeTempDir({
      dir: workspaces,
      prefix: "otk-registration-",
    });
    resources().defer(
      "remove reattach checkout",
      () => Deno.remove(project, { recursive: true }),
    );
    const { app, db, list, name, privateHome } = await dockerSidecar(
      new FakeLlm(),
      project,
    );
    const first = new WsClient(app.url);
    await first.connect(project);
    await first.wait((frame) => otherStatus(frame) === "running");
    const session = await first.rpc<ContentSession>("session.create", {
      directory: project,
      title: "Before OTK restart",
    });
    assertEquals(session.owner, "other");
    await first.close();

    async function inspect() {
      const [entry] = JSON.parse(await dockerPodman("inspect", name));
      return {
        id: entry.Id as string,
        startedAt: entry.State.StartedAt as string,
        running: entry.State.Running as boolean,
      };
    }
    const container = await inspect();
    const { id, startedAt, running } = container;
    assert(
      /^[0-9a-f]{64}$/.test(id) && startedAt && running,
      JSON.stringify(container),
    );
    const control = join(dirname(privateHome), "otk");
    const recordPath = join(control, "service.json");
    const activePath = join(control, "active-service.json");
    const recordText = await Deno.readTextFile(recordPath);
    const record: { id: string; url: string; pid: number; version: string } =
      JSON.parse(recordText);
    assert(Number.isSafeInteger(record.pid) && record.pid > 0);
    const { containerPort } = JSON.parse(
      await Deno.readTextFile(join(control, "launch.json")),
    );
    assert(Number.isInteger(containerPort) && containerPort > 0);
    const inactive = () =>
      assertRejects(() => Deno.stat(activePath), Deno.errors.NotFound);
    const unchanged = async () => {
      assertEquals(await list(), id);
      assertEquals(await inspect(), container);
    };

    // A recorded PID that contradicts the authenticated peer is not transient.
    await app.restart(async () => {
      await inactive();
      await Deno.writeTextFile(
        recordPath,
        JSON.stringify({ ...record, pid: record.pid + 1 }),
      );
    });
    const mismatched = new WsClient(app.url);
    await mismatched.connect(project);
    const rejected = await mismatched.wait((frame) => {
      const status = otherStatus(frame);
      return status === "needs-recovery" || status === "running";
    });
    assertEquals(otherStatus(rejected), "needs-recovery", "Wrong PID");
    await inactive();
    await unchanged();
    await mismatched.close();
    await app.stop();
    assertEquals(app.process.exitCode, 0, app.log);
    await Deno.writeTextFile(recordPath, recordText);

    const root = await tempDir("reattach-restart-");
    const overlay = join(root, "otk.toml");
    await Deno.writeTextFile(
      overlay,
      stringify({
        server: { host: "127.0.0.1", port: 0 },
        auth: { type: "none" },
        state: { path: app.statePath },
        harness: { type: "opencode-v1", url: "http://127.0.0.1:1", db: "" },
        log: { level: "info" },
      }),
    );
    const { child, stop } = ownedProcess(
      Deno.execPath(),
      [
        ...sourceSidecarArgs(true).slice(0, -1),
        fromFileUrl(new URL("./reattach-restart.ts", import.meta.url)),
        new URL("/api/info", record.url).href,
        id,
        `${containerPort}/tcp`,
      ],
      {
        cwd: fromFileUrl(new URL("../../", import.meta.url)),
        env: {
          OTK_CONFIG: overlay,
          TMPDIR: root,
          XDG_RUNTIME_DIR: Deno.env.get("XDG_RUNTIME_DIR"),
          DBUS_SESSION_BUS_ADDRESS: Deno.env.get("DBUS_SESSION_BUS_ADDRESS"),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let log = "";
    function recordLog(chunk: Uint8Array) {
      const text = new TextDecoder().decode(chunk);
      log += text;
      Deno.writeTextFileSync(join(root, "restart.log"), text, { append: true });
    }
    child.stdout!.on("data", recordLog);
    child.stderr!.on("data", recordLog);
    function releaseProbe() {
      if (!child.stdin!.writableEnded) child.stdin!.end();
    }
    let ws: WsClient | undefined;
    try {
      const client = new WsClient((await otkEndpoint(child)).origin);
      ws = client;
      await client.connect(project);
      const statusSeen = (wanted: ProgramContainerStatus) =>
        client.frames.some((frame) => otherStatus(frame) === wanted);
      const witness = await waitFor(
        () => ({
          held: log.includes("Registration retry held after Podman proof"),
          starting: statusSeen("starting"),
          recovery: statusSeen("needs-recovery"),
          running: statusSeen("running"),
        }),
        ({ held, starting, recovery, running }) =>
          (held && starting) || recovery || running,
      );
      assert(log.includes("First registration probe returned HTTP 503"), log);
      assert(!witness.recovery, "HTTP 503 must not publish Needs recovery");
      assert(
        !witness.running,
        "Must not publish Running before registration proof",
      );
      assert(witness.held, "Retry must re-prove Podman publication");
      await inactive();
      await unchanged();
      releaseProbe();
      await client.wait((frame) =>
        (frame.t === "welcome" &&
          frame.roster?.instances.some(({ id, status }) =>
            id === "other" && status === "connected"
          )) ||
        (frame.t === "harness" && frame.target?.id === "other" &&
          frame.target.status === "connected")
      );
      assertEquals(statusSeen("running"), true);
      const active = JSON.parse(await Deno.readTextFile(activePath));
      assertEquals(active.id, record.id);
      assertEquals(active.url, record.url);
      assertEquals(active.version, record.version);
      assertEquals(active.pid, record.pid);
      const { session: retained } = await client.rpc<MessagePage>(
        "session.messages",
        { sessionID: session.id },
      );
      assertEquals(retained.id, session.id);
      assertEquals(retained.owner, "other");
      const title = "Same live session after OTK restart";
      const renamed = await client.rpc<ContentSession>("session.rename", {
        sessionID: session.id,
        title,
      });
      assertEquals(renamed.id, session.id);
      assertEquals(renamed.title, title);
      using native = new DatabaseSync(db, { readOnly: true });
      assertEquals(
        native.prepare("SELECT title FROM session_v2 WHERE id = ?")
          .get(ids.decode(session.id))?.title,
        title,
      );
      assertEquals(statusSeen("needs-recovery"), false);
      await unchanged();
      console.log(`Reattached ${id}; same StartedAt=${startedAt} and session`);
    } finally {
      releaseProbe();
      try {
        await ws?.close();
      } finally {
        await stop();
      }
    }
  }));

Deno.test("Other starts on explicit use with live shared config and private retained history", () =>
  withResources("rootless Docker sidecar", async () => {
    assertEquals(
      await dockerPodman("info", "--format", "{{.Host.Security.Rootless}}"),
      "true",
    );
    const workspaces = join(Deno.env.get("HOME")!, "Projects");
    await Deno.mkdir(workspaces, { recursive: true });
    const project = await Deno.makeTempDir({
      dir: workspaces,
      prefix: "otk-docker-",
    });
    resources().defer(
      "remove fixture project",
      () => Deno.remove(project, { recursive: true }),
    );
    // Pasta has a private loopback; the fake model endpoint lives on the VM LAN.
    const interfaces = await new Deno.Command("ip", {
      args: ["-o", "-4", "addr", "show", "scope", "global"],
    }).output();
    assert(interfaces.success);
    const lan = new TextDecoder().decode(interfaces.stdout).match(
      /\binet (10\.\d+\.\d+\.\d+)\//,
    )?.[1];
    assert(lan, "The disposable Docker VM must have a private LAN address");
    const fake = new FakeLlm(lan);
    const a = await dockerSidecar(fake, project, false);
    const home = Deno.env.get("HOME")!;
    const sharedDirs: string[] = [];
    for (const base of [".local/state", ".local/share"]) {
      const parent = join(home, base);
      await Deno.mkdir(parent, { recursive: true });
      const dir = await Deno.makeTempDir({
        dir: parent,
        prefix: "otk-docker-",
      });
      sharedDirs.push(dir);
      resources().defer(
        "remove guest-only shared directory",
        () => Deno.remove(dir, { recursive: true }),
      );
    }
    const templateName = "opencode-docker-fixture";
    const templateDir = join(
      Deno.env.get("XDG_CONFIG_HOME") || join(home, ".config"),
      "otk/templates",
    );
    await Deno.mkdir(templateDir, { recursive: true });
    const template = join(templateDir, `${templateName}.toml`);
    await Deno.writeTextFile(
      template,
      stringify({
        ...SHIPPED_TEMPLATE,
        name: templateName,
        shared: [...SHIPPED_TEMPLATE.shared, ...sharedDirs],
      }),
      { createNew: true },
    );
    resources().defer(
      "remove guest-only container template",
      () => Deno.remove(template),
    );
    const health = async () => (await fetch(a.app.url + "/api/health")).json();
    const set = (
      enabled: boolean,
      template = templateName,
    ) =>
      a.app.restart(async () => {
        await storeContainer(a.app.statePath, enabled, template);
        if (enabled && template === templateName) {
          assert((await a.bind()).success);
        }
      });
    assertEquals((await health()).harness.kind, "opencode-v1");
    assertEquals(await a.list(), "");
    const service = join(a.config, "service.json");
    const sentinel = '{"port":1,"password":"fixture-host-sentinel"}\n';
    await Deno.writeTextFile(service, sentinel, { createNew: true });
    resources().defer(
      "remove guest-only shared service sentinel",
      () => Deno.remove(service),
    );
    await set(true);
    {
      const starter = new WsClient(a.app.url);
      await starter.connect(project);
      await starter.rpc("programs.container.start", { program: "other" });
      await starter.close();
    }
    await verifyWrapper(a.name, service, sentinel);
    async function connect(url: string) {
      const client = new WsClient(url);
      await client.connect(project);
      await client.wait((value) =>
        value.t === "welcome" &&
          value.roster?.instances.some(({ id, status }) =>
            id === "other" && status === "connected"
          ) ||
        value.t === "harness" && value.target?.id === "other" &&
          value.target.status === "connected"
      );
      return client;
    }
    let left = await connect(a.app.url);
    async function create(client: WsClient, title: string) {
      return await client.rpc<ContentSession>("session.create", {
        directory: project,
        title,
      });
    }
    async function prompt(
      client: WsClient,
      sessionID: string,
      input: string,
      output: string,
    ) {
      client.lease({
        directory: project,
        selected: sessionID,
        crumbs: [],
        rows: [],
      });
      fake.queue({ chunks: [output] });
      await client.rpc("session.prompt", {
        sessionID,
        mode: "normal",
        parts: [{ kind: "text", text: input }],
        model: { provider: "fake", model: "scripted" },
      });
      await transcript(client, sessionID, output);
    }
    async function transcript(
      client: WsClient,
      sessionID: string,
      output: string,
    ) {
      return await waitFor(
        () => client.rpc<MessagePage>("session.messages", { sessionID }),
        (value) => JSON.stringify(value.items).includes(output),
        60_000,
      );
    }
    assertEquals((await health()).harness.kind, "opencode-v1");
    const original = await (async () => {
      using db = new DatabaseSync(a.db, { readOnly: true });
      assertEquals(
        db.prepare("PRAGMA journal_mode").get()?.journal_mode,
        "wal",
      );
      assert((await Deno.stat(`${a.db}-wal`)).size > 32);
      assert((await Deno.stat(`${a.db}-shm`)).size > 0);
      const session = await create(left, "Private container session");
      const row = db.prepare("SELECT title FROM session_v2 WHERE id = ?").get(
        ids.decode(session.id),
      );
      assertEquals(row?.title, session.title);
      return session;
    })();
    await prompt(left, original.id, "dock-test prompt A", "dock-test output A");
    assert(fake.requests.length > 0);
    const history = await waitFor(
      () => left.rpc<HistoryEntry[]>("history.list", {}),
      (rows) => rows.some((row) => row.input === "dock-test prompt A"),
      60_000,
    );
    assert(history.some((row) => row.input === "dock-test prompt A"));
    await verifyTemplateApply();
    async function verifyTemplateApply() {
      const key = "other";
      const priorID = await a.list();
      const source = await Deno.readTextFile(template);
      const config = {
        ...SHIPPED_TEMPLATE,
        name: templateName,
        shared: [...SHIPPED_TEMPLATE.shared, ...sharedDirs],
      };
      const added = await Deno.makeTempDir({
        dir: home,
        prefix: "otk-test-sources-",
      });
      resources().defer(
        "remove template-apply mount witness",
        () => Deno.remove(added, { recursive: true }),
      );
      const marker = join(added, "mount-witness");
      await Deno.writeTextFile(marker, "new mounted bytes");
      const overrideSigner = join(added, "override-signer");
      const localSigner = join(project, "local-signer");
      const keyFile = join(project, "test-ssh-key");
      const witness = join(project, "signer-witness");
      for (const path of [overrideSigner, localSigner]) {
        await Deno.writeTextFile(
          path,
          '#!/bin/sh\nprintf "%s\\n" "$0" > signer-witness\nexec ssh-keygen "$@"\n',
          { mode: 0o700 },
        );
      }
      const keygen = await new Deno.Command("ssh-keygen", {
        args: ["-q", "-t", "ed25519", "-N", "", "-f", keyFile],
      }).output();
      assert(keygen.success, new TextDecoder().decode(keygen.stderr));
      await signingGit(project, "init", "-q");
      await signingGit(project, "config", "gpg.ssh.program", localSigner);
      await signingGit(project, "config", "user.signingKey", keyFile);
      async function expectSigner(id: string, signer: string) {
        await dockerPodman(
          "exec",
          id,
          "git",
          "-C",
          project,
          "-c",
          "user.name=Template Test",
          "-c",
          "user.email=template@example.test",
          "commit",
          "-S",
          "--allow-empty",
          "-m",
          "Template signer",
        );
        assertEquals(await Deno.readTextFile(witness), `${signer}\n`);
        assertStringIncludes(
          await signingGit(project, "cat-file", "commit", "HEAD"),
          "-----BEGIN SSH SIGNATURE-----",
        );
      }
      const login = join(home, ".fixture-login");
      await dockerPodman(
        "exec",
        priorID,
        "sh",
        "-c",
        'printf "private signed-in state" > "$1"',
        "_",
        login,
      );
      const profile = (
        when: (row: NonNullable<ProgramsFrame["profiles"]>[number]) => boolean,
        start = left.frames.length,
      ) =>
        left.wait(
          (frame): frame is ProgramsFrame =>
            frame.t === "programs" && left.frames.indexOf(frame) >= start &&
            frame.profiles?.some((row) => row.key === key && when(row)) ===
              true,
          60_000,
        );
      const apply = () =>
        left.rpc("programs.container.applyTemplate", { instance: key });
      const invalid = profile((row) =>
        row.status === "running" && row.templateError === "Invalid TOML syntax"
      );
      await Deno.writeTextFile(template, "[[invalid");
      await invalid;
      await assertRejects(apply, Error, "Invalid TOML syntax");
      assertEquals(await a.list(), priorID);
      const changed = profile((row) =>
        row.status === "running" &&
        row.templateChanged?.includes(
            `+ mount ~${added.slice(home.length)}`,
          ) === true &&
        row.templateChanged.includes(`+ git gpg.ssh.program=${overrideSigner}`)
      );
      await Deno.writeTextFile(
        template,
        stringify({
          ...config,
          mounts: [...config.mounts, added],
          git_config: { "gpg.ssh.program": overrideSigner },
        }),
      );
      await changed;
      assertEquals(await a.list(), priorID);
      assertEquals(
        await dockerPodman(
          "exec",
          priorID,
          "git",
          "-C",
          project,
          "config",
          "--get",
          "gpg.ssh.program",
        ),
        join(home, ".local/bin/git-ssh-sign"),
      );
      const held = fake.queueHeld({ chunks: ["Release after checking apply"] });
      const priorRequests = fake.requests.length;
      try {
        await left.rpc("session.prompt", {
          sessionID: original.id,
          mode: "normal",
          parts: [{ kind: "text", text: "Docker apply busy witness" }],
          model: { provider: "fake", model: "scripted" },
        });
        await waitFor(
          () => Promise.resolve(fake.requests.length),
          (count) => count > priorRequests,
          60_000,
        );
        await assertRejects(apply, Error, "Busy: 1 active session");
        assertEquals(await a.list(), priorID);
      } finally {
        held.release();
      }
      const beforeApply = left.frames.length;
      await waitFor(
        async () => {
          try {
            await apply();
            return true;
          } catch (error) {
            if (
              error instanceof Error && error.message.startsWith("Busy:")
            ) return false;
            throw error;
          }
        },
        Boolean,
        60_000,
      );
      const next = await a.list();
      assert(next && next !== priorID);
      assertEquals(
        await dockerPodman("exec", next, "cat", marker),
        "new mounted bytes",
      );
      assertEquals(
        await dockerPodman("exec", next, "cat", login),
        "private signed-in state",
      );
      await profile(
        (row) =>
          row.status === "running" && !row.templateChanged &&
          !row.templateError,
        beforeApply,
      );
      await left.wait((frame) =>
        frame.t === "harness" && frame.target?.id === key &&
        frame.target.status === "connected" &&
        left.frames.indexOf(frame) >= beforeApply
      );
      await transcript(left, original.id, "dock-test output A");
      await expectSigner(next, overrideSigner);
      const removed = profile((row) =>
        row.status === "running" &&
        row.templateChanged?.includes(
            `- git gpg.ssh.program=${overrideSigner}`,
          ) === true
      );
      await Deno.writeTextFile(
        template,
        stringify({
          ...config,
          mounts: [...config.mounts, added],
          git_config: { "gpg.ssh.program": "" },
        }),
      );
      await removed;
      await apply();
      const fallback = await a.list();
      assert(fallback && fallback !== next);
      await expectSigner(fallback, localSigner);
      await Deno.writeTextFile(template, source);
    }
    const shared = join(a.config, `shared-${crypto.randomUUID()}`);
    await dockerPodman(
      "exec",
      a.name,
      "bash",
      "-c",
      'printf "container write\\n" > "$1"',
      "_",
      shared,
    );
    resources().defer(
      "remove guest-only shared test file",
      () => Deno.remove(shared),
    );
    assertEquals(await Deno.readTextFile(shared), "container write\n");
    await Deno.writeTextFile(`${shared}.next`, "host replacement\n");
    await Deno.rename(`${shared}.next`, shared);
    assertEquals(
      await dockerPodman("exec", a.name, "cat", shared),
      "host replacement",
    );
    assertEquals(await Deno.readTextFile(service), sentinel);

    const releaseFiles = [join(a.cache, "opencode"), join(a.cache, "claude")];
    const cacheState = () =>
      Promise.all(releaseFiles.map(async (file) => {
        const { mode, size, ino, mtime } = await Deno.stat(file);
        assertEquals(mode! & 0o777, 0o555);
        assert(size > 1_000_000);
        return { ino, mtime };
      }));
    const cacheBefore = await cacheState();
    assertStringIncludes(
      await dockerPodman("exec", a.name, "claude", "--version"),
      SHIPPED_TEMPLATE.claude.version,
    );

    const inspect = (key: string, field: string) =>
      dockerPodman("container", "inspect", "--format", field, key);
    const originalID = await a.list();
    const startedAt = await inspect(originalID, "{{.State.StartedAt}}");
    const pidFile = join(project, "reattach.pid");
    await dockerPodman(
      "exec",
      "-d",
      originalID,
      "bash",
      "-c",
      'echo $$ > "$1"; exec sleep 600',
      "_",
      pidFile,
    );
    const pid = await waitFor(
      () => Deno.readTextFile(pidFile).catch(() => ""),
      (value) => /^\d+\n$/.test(value),
      5000,
    );
    const stillWorking = async () => {
      assertEquals(await a.list(), originalID);
      assertEquals(await inspect(originalID, "{{.State.Running}}"), "true");
      assertEquals(
        await inspect(originalID, "{{.State.StartedAt}}"),
        startedAt,
      );
      assertEquals(
        await dockerPodman(
          "exec",
          originalID,
          "cat",
          `/proc/${pid.trim()}/comm`,
        ),
        "sleep",
      );
    };
    await stillWorking();
    await left.close();
    await a.app.restart(async () => {
      assertEquals(a.app.process.exitCode, 0);
      await stillWorking();
      // A valid TOML edit must not switch a live profile's network or recipe.
      await Deno.writeTextFile(
        template,
        stringify({ ...SHIPPED_TEMPLATE, name: templateName, network: "host" }),
      );
    });
    left = await connect(a.app.url);
    await stillWorking();
    assertEquals(await cacheState(), cacheBefore);
    await transcript(left, original.id, "dock-test output A");
    await prompt(
      left,
      original.id,
      "after OTK restart",
      "same container answers",
    );
    console.log(
      `Reattached ${originalID}, unchanged StartedAt=${startedAt}; in-container PID ${pid.trim()} survived and the same session answered`,
    );
    const inside = await verifyTerminal(
      a.app.url,
      left,
      original.id,
      project,
      a.name,
    );

    const aID = await a.list();
    assert(aID);
    const leftOffset = left.frames.length;
    await dockerPodman("kill", a.name);
    await waitFor(
      () => left.frames.slice(leftOffset),
      (frames) =>
        frames.some((frame) =>
          frame.t === "harness" && frame.target?.id === "other" &&
          frame.target.status === "reconnecting"
        ) &&
        frames.some((frame) =>
          frame.t === "harness" && frame.target?.id === "other" &&
          frame.target.status === "connected"
        ),
      60_000,
    );
    assertEquals(await a.list(), aID);
    assert((await inspect(aID, "{{.State.StartedAt}}")) !== startedAt);
    await waitFor(
      () =>
        left.rpc<TerminalInfo[]>("terminal.list", { sessionID: original.id }),
      (items) =>
        items.find((item) => item.id === inside.id)?.status === "exited",
      15_000,
    );
    await prompt(
      left,
      original.id,
      "dock-test recovery A",
      "dock-test after restart",
    );
    const status = (client: WsClient, wanted: ProgramContainerStatus) =>
      client.wait((frame) =>
        frame.t === "programs" && frame.containerSettings?.status === wanted
      );
    const control = join(dirname(a.privateHome), "otk");
    const registration = join(control, "service.json");
    let registrationBefore = "";
    const currentStartedAt = await inspect(aID, "{{.State.StartedAt}}");
    const rivalRoot = await tempDir("legacy-other-rival-");
    await Deno.mkdir(join(rivalRoot, "tmp"));
    const asRival = () =>
      SidecarTest.start(
        {
          root: rivalRoot,
          directory: project,
          db: "",
          url: "http://127.0.0.1:1",
          discoveryEnv: a.discoveryEnv,
        },
        {},
        { container: true },
      );
    const registrationPath = join(control, "active-service.json");
    const controlWitness = async () => {
      const stat = await Deno.stat(registrationPath);
      return { ino: stat.ino, mtime: stat.mtime };
    };
    const witness = await controlWitness();
    const rival = await asRival();
    const rivalWS = new WsClient(rival.url);
    await rivalWS.connect(project);
    const rivalWelcome = await rivalWS.wait((frame) => frame.t === "welcome");
    assert(rivalWelcome.t === "welcome");
    assertEquals(rivalWelcome.roster?.instances.map(({ id }) => id), ["host"]);
    assert(!(await a.bind(rival.statePath)).success);
    await rivalWS.close();
    await rival.stop();
    assertEquals(await controlWitness(), witness);
    assertEquals(await inspect(aID, "{{.State.StartedAt}}"), currentStartedAt);
    const custodyPath = join(control, "custody.json");
    await Deno.rename(custodyPath, `${custodyPath}.saved`);
    try {
      const unbound = await asRival();
      const unboundWS = new WsClient(unbound.url);
      await unboundWS.connect(project);
      const welcome = await unboundWS.wait((frame) => frame.t === "welcome");
      assert(welcome.t === "welcome");
      const fact = welcome.roster?.instances.find(({ id }) => id === "other")
        ?.container;
      assertEquals(fact?.status, "needs-recovery");
      assert(fact?.failure?.diagnosticID);
      await unboundWS.close();
      await unbound.stop();
      assertEquals(await controlWitness(), witness);
      assertEquals(
        await inspect(aID, "{{.State.StartedAt}}"),
        currentStartedAt,
      );
    } finally {
      await Deno.rename(`${custodyPath}.saved`, custodyPath);
    }
    await left.close();
    await a.app.restart(async () => {
      registrationBefore = await Deno.readTextFile(registration);
      await Deno.writeTextFile(
        registration,
        JSON.stringify({
          ...JSON.parse(registrationBefore),
          password: "wrong",
        }),
      );
    });
    left = new WsClient(a.app.url);
    await left.connect(project);
    await status(left, "needs-recovery");
    assertEquals(await a.list(), aID);
    assertEquals(await inspect(aID, "{{.State.StartedAt}}"), currentStartedAt);
    assertEquals(await inspect(aID, "{{.State.Running}}"), "true");
    await assertRejects(() =>
      left.rpc("programs.container.stop", { program: "other" })
    );
    assertEquals(await inspect(aID, "{{.State.Running}}"), "true");
    await Deno.writeTextFile(registration, registrationBefore);
    await left.rpc("programs.container.start", { program: "other" });
    await status(left, "running");
    assertEquals(await inspect(aID, "{{.State.StartedAt}}"), currentStartedAt);
    await left.rpc("programs.container.stop", { program: "other" });
    await status(left, "stopped");
    assertEquals(await inspect(aID, "{{.State.Running}}"), "false");
    await left.close();
    await a.app.restart();
    left = new WsClient(a.app.url);
    await left.connect(project);
    await status(left, "stopped");
    assertEquals(await inspect(aID, "{{.State.Running}}"), "false");
    await left.rpc("programs.container.start", { program: "other" });
    await status(left, "running");
    assertEquals(await a.list(), aID);
    await transcript(left, original.id, "same container answers");
    await left.rpc("programs.container.stop", { program: "other" });
    await left.close();

    // Real Podman metadata is immutable. Substitute only test-owned entries
    // at the expected name and pin their IDs so each check fails in isolation.
    const launch = join(control, "launch.json");
    const snapshot = await Deno.readTextFile(launch);
    await dockerPodman("rename", aID, `${a.name}-saved`);
    try {
      for (const bad of ["label", "bind"]) {
        let foreign = "";
        try {
          foreign = await dockerPodman(
            "run",
            "-d",
            "--name",
            a.name,
            "--label",
            `otk.instance=${bad === "label" ? "wrong" : "other"}`,
            "--label",
            `otk.data=${dirname(a.privateHome)}`,
            "-v",
            `${bad === "bind" ? project : a.privateHome}:${home}:rw`,
            "--entrypoint",
            "sleep",
            SHIPPED_TEMPLATE.image,
            "600",
          );
          const witness = await inspect(foreign, "{{.State.StartedAt}}");
          await a.app.restart(async () => {
            await Deno.writeTextFile(
              launch,
              JSON.stringify({
                ...JSON.parse(snapshot),
                id: foreign,
                stopped: false,
              }),
            );
          });
          const client = new WsClient(a.app.url);
          await client.connect(project);
          await status(client, "needs-recovery");
          assertEquals(await inspect(a.name, "{{.Id}}"), foreign);
          assertEquals(await inspect(foreign, "{{.State.StartedAt}}"), witness);
          assertEquals(await inspect(foreign, "{{.State.Running}}"), "true");
          await client.close();
          console.log(
            `Wrong ${bad}: Needs recovery; fixture ${foreign} still running, start time unchanged`,
          );
        } finally {
          if (foreign) await dockerPodman("rm", "-f", foreign);
        }
      }
    } finally {
      await Deno.writeTextFile(launch, snapshot);
      await dockerPodman("rename", aID, a.name);
    }
    await set(false);
    assertEquals((await health()).harness.kind, "opencode-v1");
    assertEquals(await a.list(), aID);
    await set(true, "missing-template");
    assertEquals((await health()).harness.kind, "opencode-v1");
    const missing = new WsClient(a.app.url);
    await missing.connect(project);
    await assertRejects(() => create(missing, "Must not fall back to host"));
    assertStringIncludes(
      a.app.log,
      "Container template missing-template not found",
    );
    await missing.close();
    assertEquals(await Deno.readTextFile(service), sentinel);
    await a.app.stop();
    await assertOwner(a.privateHome, a.uid);
    assertEquals(await a.list(), aID);
  }));

async function verifyTerminal(
  url: string,
  client: WsClient,
  sessionID: string,
  project: string,
  hostname: string,
) {
  const transport = new TerminalSocket({
    base: new URL(url + "/api/"),
    options: {
      socket: (target) =>
        Reflect.construct(WebSocket, [target, { headers: { Origin: url } }]),
    },
  });
  resources().defer("stop Docker terminal transport", () => transport.stop());
  async function shell(container: boolean) {
    const info = await client.rpc<TerminalInfo>("terminal.create", {
      sessionID,
      cols: 80,
      rows: 24,
      ...(container ? { target: "container" } : {}),
    });
    if (container) assertEquals(info.target, "container");
    else assert(info.target !== "container");
    let connected = false;
    let output = "";
    const attachment = transport.attach(sessionID, info.id, {
      reset() {
        output = "";
      },
      resize() {},
      write(bytes) {
        output += new TextDecoder().decode(bytes);
      },
      meta(value) {
        connected = value.connected ?? connected;
      },
    });
    await waitFor(() => connected, Boolean, 10_000);
    const predicate = container ? "test -f" : "test ! -f";
    attachment.input(
      new TextEncoder().encode(
        `${predicate} /run/.containerenv && pwd${
          container ? " && hostname" : ""
        }\r`,
      ),
    );
    await waitFor(
      () => output,
      (text) => {
        const lines = text.replace(
          // deno-lint-ignore no-control-regex -- Remove terminal mode changes before matching a complete output line.
          /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g,
          "",
        ).replaceAll("\r", "").split("\n");
        return lines.includes(project) &&
          (!container || lines.includes(hostname));
      },
      12_000,
    );
    attachment.close();
    return info;
  }
  await shell(false);
  return await shell(true);
}

async function verifyWrapper(name: string, policy: string, original: string) {
  const state = async () => {
    try {
      return new Uint8Array(
        await crypto.subtle.digest("SHA-256", await Deno.readFile(policy)),
      ).toHex();
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    }
  };
  const processes = async () => {
    const top = await dockerPodman("top", name, "pid", "args");
    return top.split("\n").flatMap((line) => {
      const [pid, path, command, ...args] = line.trim().split(/\s+/);
      if (!path?.endsWith("/opencode") && path !== "opencode") return [];
      return command === "serve" ? [{ pid: Number(pid), args }] : [];
    });
  };
  const initial = await processes();
  assertEquals(initial.length, 1, "Expected one foreground opencode serve");
  const [{ pid: foreground, args }] = initial;
  assert(foreground > 0 && args.includes("--port"));
  try {
    for (
      const fixture of [
        original,
        '{"remote":false}',
        '{"disabled":true}',
        undefined,
      ]
    ) {
      if (fixture === undefined) await Deno.remove(policy);
      else await Deno.writeTextFile(policy, fixture);
      const before = await state();
      assertStringIncludes(
        await dockerPodman("exec", name, "opencode", "auth", "list"),
        "authenticated integrations",
      );
      const info = JSON.parse(
        await dockerPodman("exec", name, "opencode", "api", "get", "/api/info"),
      );
      assertEquals(info.pid, foreground);
      const tui = await new Deno.Command("python3", {
        args: [
          new URL("./wrapper-tui.py", import.meta.url).pathname,
          name,
          args[args.indexOf("--port") + 1],
        ],
      }).output();
      assert(tui.success, new TextDecoder().decode(tui.stderr));
      assertEquals(await processes(), initial);
      assertEquals(await state(), before);
    }
  } finally {
    await Deno.writeTextFile(policy, original);
  }
}

Deno.test("OTK exits cleanly when its container is removed before shutdown", () =>
  withResources("Externally removed Docker sidecar", async () => {
    const workspaces = join(Deno.env.get("HOME")!, "Projects");
    await Deno.mkdir(workspaces, { recursive: true });
    const project = await Deno.makeTempDir({
      dir: workspaces,
      prefix: "otk-docker-",
    });
    resources().defer(
      "remove fixture project",
      () => Deno.remove(project, { recursive: true }),
    );
    const a = await dockerSidecar(new FakeLlm(), project);
    const control = join(dirname(a.privateHome), "otk");
    for (const file of ["service.json", "env"]) {
      assert((await Deno.stat(join(control, file))).isFile);
    }
    const id = await a.list();
    assert(/^[0-9a-f]{64}$/.test(id), `Expected one container ID, got ${id}`);
    await dockerPodman("rm", "-f", id);
    // Stop immediately, even if the watcher has already launched a replacement.
    const current = await a.list();
    await a.app.stop();
    assert(current !== id, "The original container was not removed");
    assertEquals(a.app.process.exitCode, 0, a.app.log);
    assertEquals(await a.list(), "");
    await assertRejects(
      () => Deno.stat(join(control, "active-service.json")),
      Deno.errors.NotFound,
    );
  }));

async function proveDockerOwnerLoss() {
  // This fixture composes the real digest worker in-process. Give only the
  // fixture process its memory-probe permission, not the entire Docker suite.
  const child = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-net",
      "--allow-env",
      "--allow-run",
      "--allow-sys=systemMemoryInfo,hostname",
      fromFileUrl(new URL("./owner-loss.ts", import.meta.url)),
    ],
    stdout: "inherit",
    stderr: "inherit",
    signal: AbortSignal.timeout(300_000),
  }).output();
  assert(child.success, "Forced Docker V2 owner loss failed");
}

Deno.test(
  "Docker V2 owner-loss: fresh Chromium renders Right's held assistant tail",
  proveDockerOwnerLoss,
);

Deno.test("rolling container upgrade drains", () =>
  withResources("rolling container upgrade drains", async () => {
    assertEquals(Deno.env.get("OTK_DOCKER_TEST_DISPOSABLE"), "1");
    const links = await new Deno.Command("ip", {
      args: ["-o", "-4", "addr", "show", "scope", "global"],
    }).output();
    const lan = new TextDecoder().decode(links.stdout).match(
      /\binet (10\.\d+\.\d+\.\d+)\//,
    )?.[1];
    assert(lan);
    const hostModel = new FakeLlm();
    const model = new FakeLlm(lan);
    const native = await startFixtureNative(hostModel);
    const project = native.directory;
    const environment = Deno.env.toObject();
    const home = environment.HOME!;
    native.discoveryEnv.HOME = home;
    native.discoveryEnv.XDG_DATA_HOME = environment.XDG_DATA_HOME ||
      join(home, ".local/share");
    const configDir = join(
      environment.XDG_CONFIG_HOME || join(home, ".config"),
      "otk/templates",
    );
    const shared = join(native.root, "drain-config");
    const extraMount = join(native.root, "drain-extra-mount");
    await Deno.mkdir(configDir, { recursive: true });
    await Deno.mkdir(shared, { recursive: true });
    await Deno.mkdir(extraMount, { recursive: true });

    const overlayA = join(shared, "overlay-a.json");
    const overlayB = join(shared, "overlay-b.json");
    const writeOverlay = (path: string, includeOpenAI: boolean) =>
      Deno.writeTextFile(
        path,
        JSON.stringify({
          model: "fake/scripted",
          providers: {
            fake: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: {
                baseURL: `http://${lan}:${model.port}/v1`,
                apiKey: "fixture",
              },
              models: { scripted: { name: "scripted" } },
            },
            ...(includeOpenAI
              ? {
                openai: {
                  package: "aisdk:@ai-sdk/openai-compatible",
                  settings: {
                    baseURL: `http://${lan}:${model.port}/v1`,
                    apiKey: "fixture",
                  },
                  models: { "gpt-6.3-astra": { name: "gpt-6.3-astra" } },
                },
              }
              : {}),
          },
        }),
      );
    await writeOverlay(overlayA, true);
    await writeOverlay(overlayB, false);

    const templateName = `drain-${crypto.randomUUID()}`;
    const templateFile = join(configDir, `${templateName}.toml`);
    await writeFixtureTemplate(
      templateFile,
      templateName,
      SHIPPED_TEMPLATE.image,
      [project, shared],
      overlayA,
    );
    resources().defer(
      "remove drain template",
      () => Deno.remove(templateFile),
    );

    const app = await SidecarTest.start(
      native,
      {
        adapters: {
          override: true,
          enabled: [...composition.hostKinds],
        },
      },
      { container: true },
    );
    const install = createHash("sha256").update(app.statePath).digest("hex");
    const containerIDs = async () =>
      (await dockerPodman(
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `label=otk.install=${install}`,
      )).split("\n").filter(Boolean);
    resources().defer("remove drain test containers", async () => {
      await app.stop();
      const profiles = await recordedDockerProfiles(
        app.statePath,
        environment,
        () => {},
      );
      for (const id of await containerIDs()) {
        await dockerPodman("rm", "-f", id);
      }
      assertEquals(await containerIDs(), []);
      for (const profile of profiles) {
        await Deno.remove(profile.dataDir, { recursive: true });
      }
    }, 30_000);

    const ws = new WsClient(app.url);
    await ws.connect(project);
    const viewer = new WsClient(app.url);
    await viewer.connect(project);

    try {
      const orderFrame = await ws.wait((f) =>
        f.t === "projects.order" &&
        f.projects.some((item) => item.directories.includes(project))
      );
      assert(orderFrame.t === "projects.order");
      const projectID = orderFrame.projects.find((item) =>
        item.directories.includes(project)
      )!.id;
      const { id: programID } = await ws.rpc<{ id: string }>(
        "programs.create",
        { name: "Rolling" },
      );
      await ws.rpc("execution.set", {
        scope: { kind: "program", id: programID },
        mode: "container",
        template: templateName,
      });
      await ws.rpc("programs.assign", {
        project: projectID,
        program: programID,
      });

      const create = async (title: string, parentID?: string) => {
        const created = await ws.rpc<ContentSession>("session.create", {
          directory: project,
          title,
          ...(parentID ? { parentID } : {}),
        });
        const page = await ws.rpc<MessagePage>("session.messages", {
          sessionID: created.id,
        });
        return page.session;
      };
      const sendPrompt = (
        sessionID: string,
        text: string,
        selectedModel: { provider: string; model: string } = {
          provider: "fake",
          model: "scripted",
        },
      ) =>
        ws.rpc("session.prompt", {
          sessionID,
          mode: "normal",
          parts: [{ kind: "text", text }],
          model: selectedModel,
        });
      const waitReply = (sessionID: string, token: string) =>
        waitFor(
          () => ws.rpc<MessagePage>("session.messages", { sessionID }),
          ({ items }) =>
            JSON.stringify(items).includes(token) &&
            items.some((m) =>
              m.role === "assistant" && m.time.completed !== undefined
            ),
          60_000,
        );

      // 1. Create idle session, parent/child tree, missing-model session, and busy session on Container A.
      const idleSess = await create("Drain idle");
      const containerA = idleSess.owner!;
      assert(containerA && containerA !== "host");

      model.queue({ forPrompt: "idle turn", chunks: ["idle-reply-ok"] });
      await sendPrompt(idleSess.id, "idle turn");
      await waitReply(idleSess.id, "idle-reply-ok");

      const treeParent = await create("Drain tree parent");
      assertEquals(treeParent.owner, containerA);
      model.queue({ forPrompt: "parent turn", chunks: ["parent-reply-ok"] });
      await sendPrompt(treeParent.id, "parent turn");
      await waitReply(treeParent.id, "parent-reply-ok");

      const treeChild = await create("Drain tree child", treeParent.id);
      assertEquals(treeChild.owner, containerA);
      model.queue({ forPrompt: "child turn", chunks: ["child-reply-ok"] });
      await sendPrompt(treeChild.id, "child turn");
      await waitReply(treeChild.id, "child-reply-ok");

      const missingSess = await create("Drain missing model");
      assertEquals(missingSess.owner, containerA);
      model.queue({
        forPrompt: "special model turn",
        chunks: ["special-reply-ok"],
      });
      await sendPrompt(missingSess.id, "special model turn", {
        provider: "openai",
        model: "gpt-6.3-astra",
      });
      await waitReply(missingSess.id, "special-reply-ok");

      // Subscribe viewer WS to idleSess before upgrading so we verify live owner-changed rebind.
      viewer.send({ t: "subscribe", sessionID: idleSess.id });
      const viewerLoaded = await viewer.rpc<MessagePage>("session.messages", {
        sessionID: idleSess.id,
      });
      assertEquals(viewerLoaded.session.owner, containerA);

      // Start a held busy turn on Container A before launching the upgrade.
      const busySess = await create("Drain busy");
      assertEquals(busySess.owner, containerA);
      const held = model.queueHeld({
        forPrompt: "busy held turn",
        chunks: ["busy-reply-finished"],
      });
      const beforeBusyReqs = model.requests.length;
      await sendPrompt(busySess.id, "busy held turn");
      await waitFor(
        () => Promise.resolve(model.requests.length),
        (count) => count > beforeBusyReqs,
        60_000,
      );

      let released = false;
      try {
        // 2. Edit template (add extra mount & point to overlayB lacking `extra` apiKey).
        await writeFixtureTemplate(
          templateFile,
          templateName,
          SHIPPED_TEMPLATE.image,
          [project, shared, extraMount],
          overlayB,
        );

        const beforeUpgradeFrames = viewer.frames.length;
        const upgraded = await ws.rpc<
          { drainID: string; targetInstance?: string }
        >("programs.container.upgrade", { instance: containerA });
        assert(upgraded.drainID);

        // 3. Wait for Container B to start, promote, and enter active draining.
        const activePrograms = await ws.wait(
          (f): f is ProgramsFrame =>
            f.t === "programs" &&
            f.profiles?.some((p) =>
                p.instance === containerA && p.drain?.state === "active" &&
                p.drain.peerInstance.length > 0
              ) === true,
          120_000,
        );
        assert(activePrograms.t === "programs");
        const sourceRow = activePrograms.profiles!.find((p) =>
          p.instance === containerA
        )!;
        const containerB = sourceRow.drain!.peerInstance;
        assert(containerB && containerB !== containerA);
        await dockerPodman(
          "exec",
          `otk-oc-${containerB}`,
          "test",
          "-d",
          extraMount,
        );

        // 4. New session lands on Container B.
        const freshOnB = await create("Fresh on B");
        assertEquals(freshOnB.owner, containerB);

        // 5. Idle session and parent/child tree drain to Container B; viewer gets owner-changed!
        for (
          const [id, token] of [
            [idleSess.id, "idle-reply-ok"],
            [treeParent.id, "parent-reply-ok"],
            [treeChild.id, "child-reply-ok"],
          ] as const
        ) {
          const moved = await waitFor(
            () => ws.rpc<MessagePage>("session.messages", { sessionID: id }),
            (page) =>
              page.session.owner === containerB &&
              JSON.stringify(page.items).includes(token),
            90_000,
          );
          assertEquals(moved.session.owner, containerB);
        }

        const ownerChanged = await viewer.wait(
          (f) =>
            viewer.frames.indexOf(f) >= beforeUpgradeFrames &&
            f.t === "transcript.invalidated" &&
            f.sessionID === idleSess.id &&
            f.reason === "owner-changed",
          30_000,
        );
        assert(ownerChanged.t === "transcript.invalidated");
        assertEquals(ownerChanged.instanceID, containerB);
        assertEquals(ownerChanged.fromInstanceID, containerA);

        // 6. Missing-model session stays on A and drain reports missingModels (red light)!
        const blockedFrame = await ws.wait(
          (f): f is ProgramsFrame =>
            f.t === "programs" &&
            f.profiles?.some((p) =>
                p.instance === containerA &&
                p.drain?.missingModels?.includes("openai/gpt-6.3-astra") ===
                  true
              ) === true,
          60_000,
        );
        assert(blockedFrame.t === "programs");
        assert(
          blockedFrame.profiles!.find((p) => p.instance === containerB)?.drain
            ?.missingModels?.includes("openai/gpt-6.3-astra"),
        );
        const stillOnA = await ws.rpc<MessagePage>("session.messages", {
          sessionID: missingSess.id,
        });
        assertEquals(stillOnA.session.owner, containerA);
        const busyStillOnA = await ws.rpc<MessagePage>("session.messages", {
          sessionID: busySess.id,
        });
        assertEquals(busyStillOnA.session.owner, containerA);

        // 7. Release held busy session -> finishes uninterrupted on A, then drains to B!
        held.release();
        released = true;
        await waitReply(busySess.id, "busy-reply-finished");
        await waitFor(
          () =>
            ws.rpc<MessagePage>("session.messages", { sessionID: busySess.id }),
          (page) =>
            page.session.owner === containerB &&
            JSON.stringify(page.items).includes("busy-reply-finished"),
          90_000,
        );

        // 8. Sign in `openai` on Container B -> clears red light, drains last session, stops A!
        const beforeSignInFrames = ws.frames.length;
        await ws.rpc("providers.start", {
          instance: containerB,
          kind: "key",
          integrationID: "openai",
          key: "sk-fixture",
        });

        await waitFor(
          () =>
            ws.rpc<MessagePage>("session.messages", {
              sessionID: missingSess.id,
            }),
          (page) =>
            page.session.owner === containerB &&
            JSON.stringify(page.items).includes("special-reply-ok"),
          90_000,
        );

        // Container A stops automatically once all sessions have drained!
        await ws.wait(
          (f): f is ProgramsFrame =>
            ws.frames.indexOf(f) >= beforeSignInFrames &&
            f.t === "programs" &&
            f.profiles?.some((p) =>
                p.instance === containerA && p.status === "stopped"
              ) === true,
          60_000,
        );
        assertEquals(
          await dockerPodman(
            "inspect",
            "--format",
            "{{.State.Running}}",
            `otk-oc-${containerA}`,
          ),
          "false",
        );
      } finally {
        if (!released) held.release();
      }
    } finally {
      await viewer.close();
      await ws.close();
    }
  }));
