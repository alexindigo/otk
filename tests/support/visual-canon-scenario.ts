// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../fixtures/permission-options.ts";
import { fixture } from "./config.ts";
import { inboxBrowserFixture } from "./inbox-browser.ts";
import { nativeBinary, nativeVersion } from "./native.ts";
import { resources } from "./resources.ts";
import { WsClient } from "./ws-client.ts";
import type { ControlRequest, Json, TestLease } from "./fixture-control.ts";
import type {
  CatalogAgent,
  DirectoryCatalog,
  FormRequest,
  Message,
  MessagePage,
  ModelCatalog,
  PermissionRequest,
  QuestionRequest,
  TaskImageItem,
} from "@otk/protocol";
import { usageHeader, UsageLedger } from "@otk/protocol";
import { encodeBase64 } from "@std/encoding/base64";
import { basename, join } from "@std/path";
import { publishUsage, turnDetail } from "./usage-summary.ts";
import { PermissionStore, Projects } from "@otk/store";
import { ProgramContainerRuntime } from "../../core/features/program-container-runtime.ts";
import { InstanceRuntime } from "../../core/instances.ts";
import { readAnsweredQuestion } from "./visual-answered-native.ts";
import {
  followUp,
  reviewImage,
  reviewModel,
  reviewPrompt,
  reviewReply,
  runningReply,
  VISUAL_TIME,
} from "./visual-canon-content.ts";
import { VISUAL_DISCOVERED, VISUAL_REVIEW } from "./visual-canon-ids.ts";
import { compactedMessages } from "./visual-compaction.ts";
import { seedRecoveredRetry } from "./visual-recovered-retry.ts";
import { failedRunMessages } from "./visual-run-failed.ts";
import { sidebarWorktreeSeeds } from "./visual-worktrees.ts";
import { visualCtaProvider } from "./visual-cta-provider.ts";
import {
  visualCompletionCommands,
  visualCompletionFiles,
} from "./visual-completion-catalog.ts";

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
const question = {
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
} satisfies QuestionRequest;

/** An isolated deterministic harness behind the same shipped app and RPCs. */
export async function visualCanonScenario(
  profile: "canonical" | "completion" | "desktop" | "cta" = "canonical",
) {
  const root = await fixture();
  const rich = profile === "desktop";
  const cta = profile === "cta";
  let providerMethod: "key" | "oauth" = "key";
  const originIsPrinted = cta &&
    Deno.env.get("OTK_TEST_STACK_ID")?.endsWith("-visual-cta-add-server@1280");
  const completionCatalog = profile === "completion";
  const now = () => VISUAL_TIME - 1_000;
  let environment: Readonly<Record<string, string>> | undefined;
  if (rich || cta) {
    // This controller is a dedicated process for the desktop visual fixture.
    // Fix the wall clock before constructing the real stores so a real
    // projects.visit RPC uses the same time as the seeded visit. Keep actual
    // timer scheduling and the monotonic clock intact.
    const wallClock = Date.now;
    resources().defer("desktop visual wall clock", () => {
      Date.now = wallClock;
    });
    Date.now = now;

    // Product shells normally start with -l. Guest profiles can run children
    // such as Debian's `id -u`, which legitimately enter the PTY inventory.
    // Start the real Bash PTY without profile work for this idle scene. Keep
    // the launcher basename equal to the shell's Linux comm for tracking.
    const shell = join(root, "bash");
    await Deno.writeTextFile(
      shell,
      "#!/bin/sh\nexec /bin/bash --noprofile --norc -i\n",
      { createNew: true, mode: 0o700 },
    );
    const env: Record<string, string> = {
      ...Deno.env.toObject(),
      SHELL: shell,
    };
    // The CTA Settings fixtures have no local signing agent. An inherited
    // socket, even an offline one, changes the section and scroll extent.
    if (cta) delete env.SSH_AUTH_SOCK;
    environment = env;
  }
  let asking = false;
  let nativeQuestion = false;
  let answered: MessagePage | undefined;
  let loaded = false;
  let desktop = false;
  let executionConfigured = false;
  let pendingPermission = false;
  let pendingForm: FormRequest | undefined;
  const formWatchers = new Set<() => void>();
  const image = {
    kind: "file" as const,
    source: "upload" as const,
    name: "panel-mockup.png",
    mime: "image/png",
    dataBase64: encodeBase64(await Deno.readFile(reviewImage)),
  };
  const usage = new UsageLedger(VISUAL_REVIEW, [usageHeader(reviewReply)])
    .snapshot();
  const demands = new Set<string>();
  const watch = new Set<
    { directory: string; receive(value: DirectoryCatalog): void }
  >();
  const agents: CatalogAgent[] = [{
    name: "build",
    model: selection,
    variant: "high",
    primary: true,
    mention: false,
  }];
  const desktopAgents: CatalogAgent[] = [
    {
      name: "build",
      description: "Implement and verify changes",
      model: reviewModel,
      variant: "high",
      primary: true,
      mention: true,
    },
    {
      name: "plan",
      description: "Review the design before editing",
      primary: true,
      mention: true,
    },
    {
      name: "review",
      description: "Check coverage and release risks",
      primary: true,
      mention: true,
    },
  ];
  const desktopCatalog: ModelCatalog = {
    defaultState: "configured",
    default: reviewModel,
    providers: [{
      id: "openai",
      name: "OpenAI",
      models: [
        {
          id: reviewModel.model,
          name: "GPT-6.1 Sol",
          variants: ["low", "medium", "high"],
          status: "active",
          free: false,
          contextLimit: 128_000,
        },
        {
          id: "gpt-6.1-mini",
          name: "GPT-6.1 Mini",
          variants: ["medium", "high"],
          status: "active",
          free: false,
          contextLimit: 64_000,
        },
      ],
    }, {
      id: "anthropic",
      name: "Anthropic",
      models: [
        {
          id: "opus",
          name: "Claude Opus",
          variants: ["low", "high"],
          status: "active",
          free: false,
          contextLimit: 200_000,
        },
      ],
    }],
  };
  const permission: PermissionRequest = {
    id: "review-permission",
    sessionID: VISUAL_REVIEW,
    kind: "bash",
    title: "Run release checks",
    patterns: ["deno task check:release"],
    alwaysPatterns: ["deno task check:release"],
    options: standardPermissionOptions,
    detail: { kind: "bash", command: "deno task check:release" },
    time: VISUAL_TIME - 3000,
  };
  const richMessages = [reviewPrompt, reviewReply];
  const directoryCatalog = (directory: string): DirectoryCatalog => ({
    directory,
    generation: "visual-canon",
    revision: loaded ? 2 : 1,
    paths: { style: "posix", separator: "/" },
    values: {
      models: loaded
        ? {
          state: "ready",
          value: desktop ? desktopCatalog : catalog,
          revision: 2,
        }
        : { state: "digesting", revision: 1 },
      agents: {
        state: "ready",
        value: desktop ? desktopAgents : agents,
        revision: 1,
      },
      ...(completionCatalog
        ? {
          commands: {
            state: "ready",
            value: visualCompletionCommands,
            revision: 1,
          },
          files: {
            state: "ready",
            value: visualCompletionFiles(directory),
            revision: 1,
          },
        }
        : {}),
    },
  });
  const publishCatalog = (directory?: string) => {
    loaded = true;
    for (const lease of watch) {
      if (!directory || lease.directory === directory) {
        lease.receive(directoryCatalog(lease.directory));
      }
    }
  };
  const childPrompt: Message = {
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
  };
  const childMessages: Message[] = [childPrompt];
  const parentMessages: Message[] = [{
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
  }];
  const programContainers = rich || cta
    ? new ProgramContainerRuntime(
      "debian",
      [{
        name: "debian",
        label: "Code review (Debian)",
        network: "host",
        kind: "injected",
        opencode: "2.2.6",
        mounts: [],
      }],
      undefined,
      () =>
        Promise.reject(
          new Error("Canonical scenes do not start execution containers"),
        ),
    )
    : undefined;
  const f = await inboxBrowserFixture(
    root,
    [],
    {
      [VISUAL_REVIEW]: richMessages,
      [VISUAL_PARENT]: parentMessages,
      [VISUAL_CHILD]: childMessages,
    },
    undefined,
    rich
      ? (db, entries) => {
        new Projects(db, now).add("local", entries[0].directory);
        const journal = new PermissionStore(db, () => VISUAL_TIME - 45_000);
        const request = { ...permission, id: "previous-review-permission" };
        const id = journal.start({
          session: VISUAL_REVIEW,
          requestID: request.id,
          request: JSON.stringify(request),
          reply: "once",
          source: "manual",
        });
        journal.finish(id, { outcome: "confirmed" });
      }
      : undefined,
    {
      environment,
      now,
      port: originIsPrinted ? 46245 : undefined,
      programContainers,
      seed(entries) {
        if (completionCatalog) {
          // Slash currently exposes the project-path submenu's internal close
          // command. Its adapter path must not depend on the controller's TMPDIR.
          for (const entry of entries) {
            entry.directory = join(
              "/workspace/projects",
              basename(entry.directory),
            );
          }
        }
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
        ...(cta
          ? {
            providers: visualCtaProvider(Date.now() + 60 * 60 * 1000, () =>
              providerMethod),
          }
          : {}),
        promptDelivery: true,
        permissions: {
          listPermissions: (sessionID) =>
            Promise.resolve(
              pendingPermission && sessionID === VISUAL_REVIEW
                ? [permission]
                : [],
            ),
          replyPermission: () => {
            setPermission(false);
            return Promise.resolve();
          },
        },
        forms: {
          list: () => Promise.resolve(pendingForm ? [pendingForm] : []),
          watch: (notify) => {
            formWatchers.add(notify);
            return () => void formWatchers.delete(notify);
          },
          reply: () => Promise.resolve(),
          cancel: () => Promise.resolve(),
        },
        images: {
          list: ({ id, source, filter }) => {
            const item: TaskImageItem = {
              source,
              name: source === "attached" ? image.name : "panel-review.png",
              messageID: source === "attached"
                ? reviewPrompt.id
                : reviewReply.id,
              partID: source === "attached" ? "file:0" : "tool:check-release:0",
              mime: image.mime,
              created: reviewPrompt.time.created,
              text: "Release checklist and panel mockup",
              ...(source === "tool" ? { tool: "read", agent: "build" } : {}),
            };
            const items =
              id === VISUAL_REVIEW && item.name.includes(filter ?? "")
                ? [item]
                : [];
            return Promise.resolve({
              id,
              items,
              count: items.length,
              complete: true,
            });
          },
          attachment: ({ sessionID, partID }) =>
            Promise.resolve(
              sessionID === VISUAL_REVIEW &&
                ["file:0", "tool:check-release:0"].includes(partID)
                ? image
                : null,
            ),
        },
        usage: {
          getUsage: (_sessionID, turnID) =>
            Promise.resolve(turnDetail(usage, turnID)),
        },
        agents: {
          listAgents: () => Promise.resolve(desktop ? desktopAgents : agents),
        },
        models: {
          listModels: () => Promise.resolve(desktop ? desktopCatalog : catalog),
        },
        ...(completionCatalog
          ? {
            commands: {
              listCommands: () => Promise.resolve(visualCompletionCommands),
              command: () =>
                Promise.reject(new Error("Visual scenes do not run commands")),
            },
          }
          : {}),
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
              if (!desktop) publishCatalog(directory);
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
          async answerQuestion(requestID, answers) {
            if (!asking || requestID !== question.id) {
              throw new Error("Unknown canonical question");
            }
            if (answers && nativeQuestion) {
              answered = await readAnsweredQuestion({
                version: nativeVersion,
                directory: f.entries[0].directory,
                question,
                answers,
                model: selection,
                promptAt: childPrompt.time.created,
                askAt: VISUAL_TIME - 20_000,
              });
            } else if (answers) {
              // Preserve the original approved question-answered frames.
              const created = VISUAL_TIME - 20_000;
              childMessages.push({
                id: "visual-question-reply",
                sessionID: VISUAL_CHILD,
                role: "assistant",
                replyTo: "visual-child-message",
                agent: "build",
                model: selection,
                time: { created, completed: created + 10_000 },
                tokens: {
                  input: null,
                  output: null,
                  reasoning: null,
                  cache: { read: null, write: null },
                },
                cost: null,
                interrupted: false,
                parts: [{
                  id: "visual-question-part",
                  kind: "tool",
                  call: {
                    tool: "question",
                    callID: question.id,
                    status: "completed",
                    time: { start: created + 1_000, end: created + 9_000 },
                    questions: question.questions.map((item, i) => ({
                      text: item.text,
                      options: item.options,
                      answer: answers[i],
                    })),
                  },
                }, {
                  id: "visual-question-continuation",
                  kind: "text",
                  synthetic: false,
                  blocks: [{
                    b: "paragraph",
                    inline: [{
                      i: "text",
                      text: "I will retain the full record.",
                    }],
                  }],
                }],
              });
            }
            setQuestion(false);
          },
        },
      },
    },
  );
  const listMessages = f.app.backend.core.listMessages.bind(f.app.backend.core);
  f.app.backend.core.listMessages = async function listVisualMessages(
    id,
    options,
    signal,
  ) {
    const fixture = await listMessages(id, options, signal);
    const page = id === VISUAL_CHILD ? answered : undefined;
    if (!page || options.before) return fixture;
    // The canonical session remains in the inbox fixture's identity and replay
    // domain. All turn facts and answer/continuation records are adapter output.
    return {
      ...page,
      sessionID: fixture.sessionID,
      session: fixture.session,
      from: fixture.from,
      clock: fixture.clock,
      version: fixture.version,
      prompt: fixture.prompt,
      items: page.items.map((message) => ({ ...message, sessionID: id })),
    };
  };
  const entry = f.entries[0];
  function setQuestion(on: boolean) {
    asking = on;
    f.update(VISUAL_CHILD, {}, {
      permissions: [],
      inputs: on ? [question.id] : [],
    });
    f.publish(
      VISUAL_CHILD,
      on ? { op: "question.upsert", request: question } : {
        op: "question.remove",
        sessionID: VISUAL_CHILD,
        requestID: question.id,
      },
    );
  }
  function setPermission(on: boolean) {
    pendingPermission = on;
    f.update(VISUAL_REVIEW, {}, {
      permissions: on ? [permission.id] : [],
      inputs: [],
    });
    f.publish(
      VISUAL_REVIEW,
      on ? { op: "permission.upsert", request: permission } : {
        op: "permission.remove",
        requestID: permission.id,
        sessionID: VISUAL_REVIEW,
      },
    );
  }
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
        case "endTest": {
          if (asking) setQuestion(false);
          nativeQuestion = false;
          answered = undefined;
          childMessages.splice(0, childMessages.length, childPrompt);
          parentMessages.splice(1);
          if (desktop && richMessages.length > 2) {
            richMessages.length = 2;
            f.update(VISUAL_REVIEW, { status: "idle" });
          }
          if (pendingForm) {
            pendingForm = undefined;
            f.update(VISUAL_REVIEW, {}, { permissions: [], inputs: [] });
            formWatchers.forEach((notify) => notify());
          }
          lease = undefined;
          return null;
        }
        case "productRpc":
          return await client.rpc(frame.params.method, frame.params.params);
        case "observe":
          return { demands: [...demands] };
        case "auxiliary": {
          if (!cta) {
            throw new Error("Authentication pose requires the CTA profile");
          }
          const kind = frame.params.kind;
          if (kind !== "setup" && kind !== "password") {
            throw new Error("Unsupported canonical authentication pose");
          }
          const auth = kind === "setup" ? { type: "" } : {
            type: "password",
            username: "tester",
            password: "visual-fixture-password",
            secretkey: "visual-fixture-key-000000000000000",
          };
          const authRoot = await resources().tempDir("visual-auth-");
          const peer = await inboxBrowserFixture(
            authRoot,
            [],
            {},
            undefined,
            undefined,
            {
              auth,
              capabilities: {},
              now,
            },
          );
          return { url: peer.url };
        }
        case "scenario": {
          const action = frame.params.action;
          if (action === "select-visual-provider-oauth" && cta) {
            providerMethod = "oauth";
            return null;
          }
          if (action === "seed-visual-compaction") {
            childMessages.splice(
              0,
              childMessages.length,
              ...compactedMessages(VISUAL_CHILD),
            );
            return null;
          }
          if (action === "seed-visual-worktrees") {
            const seeds = sidebarWorktreeSeeds(
              entry.directory,
              entry.projectID,
            );
            const worktrees = seeds.slice(1).map(({ directory }) => directory);
            for (const directory of worktrees) await Deno.mkdir(directory);
            f.app.index.projectSeeds(seeds);
            f.app.index.projectAuthority("current");
            await f.addPublished(
              ...worktrees.map((directory, i) => ({
                ...entry,
                id: `tstv1-visual-worktree-${i}`,
                directory,
                title: `Worktree ${i + 1}`,
              })),
            );
            for (const { directory } of seeds) {
              await client.rpc("projects.visit", { directory, active: true });
            }
            return worktrees;
          }
          if (frame.params.target === "visual-terminal-paste") {
            if (!cta) throw new Error("Terminal pose requires the CTA profile");
            parentMessages.push({
              ...reviewReply,
              id: "terminal-paste-reply",
              sessionID: VISUAL_PARENT,
              replyTo: "visual-parent-message",
              parts: [{
                id: "terminal-paste-text",
                kind: "text",
                synthetic: false,
                blocks: [{
                  b: "paragraph",
                  inline: [{ i: "code", text: "printf review" }],
                }],
              }],
            });
            return null;
          }
          if (frame.params.sessionID === VISUAL_CHILD && action === "succeed") {
            await seedRecoveredRetry(
              client,
              entry.directory,
              VISUAL_CHILD,
              childMessages,
            );
            return null;
          }
          if (frame.params.sessionID === VISUAL_CHILD && action === "fail") {
            childMessages.splice(
              0,
              childMessages.length,
              ...await failedRunMessages(VISUAL_CHILD),
            );
            return null;
          }
          if (frame.params.sessionID === VISUAL_REVIEW) {
            switch (action) {
              case "hold": {
                loaded = false;
                demands.clear();
                if (desktop) break;
                desktop = true;
                await f.addPublished({
                  ...entry,
                  id: VISUAL_REVIEW,
                  title: "Review release evidence",
                }, {
                  ...entry,
                  id: VISUAL_DISCOVERED,
                  title: "Check the nightly build",
                });
                publishUsage(f.app.index, usage);
                await client.rpc("tasks.create", {
                  directory: entry.directory,
                  name: "Release review",
                  sessions: [VISUAL_REVIEW],
                });
                const { id } = await client.rpc<{ id: string }>(
                  "programs.create",
                  { name: "Release engineering" },
                );
                await client.rpc("programs.create", { name: "Design tools" });
                const order = client.frames.findLast((frame) =>
                  frame.t === "projects.order"
                );
                const project = order?.t === "projects.order" &&
                  order.projects.find((p) =>
                    p.directories.includes(entry.directory)
                  );
                if (!project) throw new Error("Missing review project");
                await client.rpc("programs.assign", {
                  project: project.id,
                  program: id,
                });
                break;
              }
              case "release":
                publishCatalog();
                break;
              case "freeze":
                setPermission(true);
                break;
              case "stop":
                setPermission(false);
                break;
              case "thaw":
                pendingForm = {
                  id: "review-form",
                  owner: { kind: "session", sessionID: VISUAL_REVIEW },
                  directory: "/workspace/otk",
                  title: "Configure report export",
                  fields: [{
                    key: "name",
                    type: "string",
                    title: "Report name",
                    required: true,
                    default: "December release",
                  }, {
                    key: "format",
                    type: "string",
                    title: "Format",
                    default: "html",
                    options: [{ value: "html", label: "HTML report" }, {
                      value: "md",
                      label: "Markdown",
                    }],
                  }, {
                    key: "checks",
                    type: "boolean",
                    title: "Include check results",
                    default: true,
                  }],
                };
                f.update(VISUAL_REVIEW, {}, {
                  permissions: [],
                  inputs: [pendingForm.id],
                });
                formWatchers.forEach((notify) => notify());
                break;
              case "seed-visual-discovered":
                // A second native Discovered session, not the task created
                // by the Add project workflow or a side effect of settings.
                await f.addPublished({
                  ...entry,
                  id: "tstv1-canonical-discovered-second",
                  title: "New session",
                });
                break;
              case "disconnect": {
                if (executionConfigured) break;
                // Like the step 17 board, make the tracked project explicitly
                // run on Host while its parent program selects a template.
                await client.rpc("projects.visit", {
                  directory: entry.directory,
                  active: true,
                });
                const order = client.frames.findLast((frame) =>
                  frame.t === "projects.order"
                );
                const project = order?.t === "projects.order" &&
                  order.projects.find((p) =>
                    p.directories.includes(entry.directory)
                  );
                const programs = client.frames.findLast((frame) =>
                  frame.t === "programs"
                );
                const program = programs?.t === "programs" &&
                  programs.programs.find((p) =>
                    p.name === "Release engineering"
                  );
                if (!project || !program) {
                  throw new Error("Missing registered project or program");
                }
                await client.rpc("execution.set", {
                  scope: { kind: "project", id: project.id },
                  mode: "host",
                });
                await client.rpc("execution.set", {
                  scope: { kind: "program", id: program.id },
                  mode: "container",
                  template: "debian",
                });
                executionConfigured = true;
                break;
              }
              case "template-changed": {
                const programs = client.frames.findLast((frame) =>
                  frame.t === "programs"
                );
                const program = programs?.programs.find((row) =>
                  row.name === "Release engineering"
                );
                if (!program || !programContainers) {
                  throw new Error("Missing template-apply program");
                }
                const id = "p-01234567890123456789";
                programContainers.add({
                  instance: new InstanceRuntime({
                    id,
                    kind: "opencode-in-docker",
                  }, f.app.backend),
                  lifecycle: {
                    startContainer: () => Promise.resolve(),
                    stopContainer: () => Promise.resolve(),
                  },
                  scope: { kind: "program", id: program.id },
                  template: "debian",
                  generation: 1,
                });
                programContainers.publishStatus(id, "running");
                programContainers.publishTemplateStatus(id, {
                  templateChanged: ["+ mount ~/Sources"],
                });
                break;
              }
              case "succeed":
                f.update(VISUAL_REVIEW, { status: "busy" });
                richMessages.push(followUp, runningReply);
                f.publish(VISUAL_REVIEW, {
                  op: "message.upsert",
                  message: followUp,
                });
                f.publish(VISUAL_REVIEW, {
                  op: "message.upsert",
                  message: runningReply,
                });
                break;
              case "fail": {
                const failed = {
                  ...runningReply,
                  time: { ...runningReply.time, completed: VISUAL_TIME - 1000 },
                  error: {
                    kind: "provider",
                    message:
                      "The provider could not finish the report. Try again.",
                  },
                };
                f.update(VISUAL_REVIEW, { status: "idle" });
                richMessages[richMessages.length - 1] = failed;
                f.publish(VISUAL_REVIEW, {
                  op: "message.upsert",
                  message: failed,
                });
                break;
              }
              default:
                throw new Error("Unknown desktop scene action");
            }
            return null;
          }
          if (frame.params.target === "model-catalog") {
            if (action === "hold") {
              loaded = false;
              demands.clear();
              return null;
            }
            if (action === "release") {
              publishCatalog();
              return null;
            }
          }
          if (action === "hold" || action === "release") {
            const run = "fixture-run:canonical";
            f.update(frame.params.sessionID ?? VISUAL_PARENT, {
              status: action === "hold" ? "busy" : "idle",
              activity: {
                work: {
                  keys: action === "hold" ? [run] : [],
                  fresh: true,
                  ...(action === "hold" &&
                      frame.params.target === "sidebar-run-clock"
                    ? {
                      items: [{
                        id: run,
                        kind: "execution",
                        label: "Execution",
                        title: "Approve the visual regression workflow",
                        startedAt: now(),
                      }],
                    }
                    : {}),
                },
                permissions: { keys: [], fresh: true },
                inputs: { keys: [], fresh: true },
              },
            });
          } else if (action === "freeze" || action === "thaw") {
            nativeQuestion = action === "freeze" &&
              frame.params.target === "question-answered-native";
            setQuestion(action === "freeze");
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
