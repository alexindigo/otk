// SPDX-License-Identifier: LGPL-3.0-only
/** Slash commands and shell commands run through `submitComposerDraft` and the
 * real command hub / harness command owner: each sends one ledger enqueue of
 * its kind (never falling through to the default prompt send), carries the
 * effective selection (omitting variant for shell), runs local commands even
 * during a held send, and refuses offline slash/shell sends while keeping the
 * draft.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - composer/draft-custody `composer.custody-shell-before-rpc-settlement` and
 *   `composer.custody-slash-before-rpc-settlement`: composer clears at Send, a
 *   newer draft typed before the receipt stays intact, and one enqueue of its
 *   kind goes out.
 * - composer/commands `composer.pending-send-input-command-after-keyboard` and
 *   `button`: a local command runs while a previous send is held, and a new
 *   draft is blocked with "Previous message still sending" until settled.
 * - composer/selection
 *   `composer.pickers-native-selection-favourites-keys-slash-shell`: a slash
 *   command carries agent, model and variant; a shell command carries agent
 *   and model and omits variant.
 * - composer/submission
 *   `composer.normal-submission-promotes-once-and-persists-success`, `shell`
 *   and `slash`: each path enqueues one ledger item of its kind and never
 *   promotes or creates a task.
 */
import { assert, assertEquals } from "@std/assert";
import {
  CommandHub,
  type ComposerSubmitFeature,
  createHarnessCommands,
  effectiveSelection,
  type Selection,
} from "@otk/client";
import type {
  AgentOption,
  ModelCatalog,
  OutboxCommand,
  OutboxInput,
  OutboxShell,
  PromptPart,
} from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { boundComposer, composerClock } from "../kit/composer.ts";
import { FakeHost } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { outcome, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const target: Selection = { sidecarId: "local", sessionID: "tstv1-cmd" };
const agents: AgentOption[] = [
  { id: "build", name: "Build" },
  { id: "reviewer", name: "Reviewer" },
];
const catalog: ModelCatalog = {
  defaultState: "applied",
  default: { provider: "fake2", model: "scripted" },
  providers: [{
    id: "fake2",
    name: "Second fixture provider",
    models: [{
      id: "scripted",
      name: "Scripted with variants",
      variants: ["low", "high"],
      status: "active",
      free: null,
    }],
  }],
};

function parseSlash(input: string): { command: string; args: string } | null {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(input);
  return match ? { command: match[1], args: match[2] ?? "" } : null;
}

Deno.test("slash, local and shell commands route through submitComposerDraft", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({
    now: environment.now,
    capabilities: ["prompt", "commands", "shell"],
  });
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: target.sessionID }],
    tasks: { task: [target.sessionID] },
    opened: [target.sessionID],
  });
  const heldNormal = host.hold("session.outbox.enqueue", {
    match: (params) => (params as OutboxInput).kind === undefined,
    times: 1,
    reply: (call) => ({
      result: {
        messageID: (call.params as OutboxInput).messageID,
        state: { phase: "admitted" },
      },
    }),
  });
  host
    .on("session.get", {
      reply: {
        result: {
          id: target.sessionID,
          directory: "/project",
          projectID: "project",
          title: target.sessionID,
          archived: false,
          time: { created: 1, updated: 1 },
        },
      },
    })
    .on("session.outbox.enqueue", {
      reply: (call) => ({
        result: {
          messageID: (call.params as OutboxInput).messageID,
          state: { phase: "admitted" },
        },
      }),
    });

  const page = clientPage({ environment, host, history });
  const hub = new CommandHub(() => ({
    sidecar: target.sidecarId,
    session: target.sessionID,
  }));
  const enterShell = hub.register({
    id: "prompt.shell.enter",
    name: "prompt.shell.enter",
    title: "Enter shell mode",
    category: "Prompt",
    run: () => {
      box.edit((current) => ({ ...current, mode: "shell", input: "" }));
    },
  });
  const harness = createHarnessCommands(hub, {
    available: () => page.client.sidecars.state.list[0].status === "connected",
    execute: async (command, args, origin, capture) => {
      const selection = (args.selection as Record<string, unknown>) ?? {};
      await page.client.actions.send(
        target,
        {
          kind: "command",
          command: command.name,
          arguments: String(args.arguments ?? ""),
          parts: (args.parts as Extract<PromptPart, { kind: "file" }>[]) ?? [],
          ...selection,
        },
        origin ?? "composer",
        capture,
      );
    },
  });
  harness.update([{
    name: "probe",
    aliases: [],
    description: "Submission owner probe",
    source: "server",
  }]);

  const submittedLog: { input: string; handled: boolean }[] = [];
  const slashFeature: ComposerSubmitFeature = {
    async submit(draft, parts, selection, draftSend) {
      if (draft.mode !== "normal") return false;
      const parsed = parseSlash(draft.input);
      if (!parsed) return false;
      const invocation = hub.parse(parsed.command, parsed.args);
      if (!invocation) return false;
      await hub.run(invocation.id, {
        ...(invocation.args as object ?? {}),
        selection,
        parts: parts.filter((
          part,
        ): part is Extract<PromptPart, { kind: "file" }> =>
          part.kind === "file"
        ),
      }, { ...hub.context(), draftSend });
      return true;
    },
  };
  const shellFeature: ComposerSubmitFeature = {
    async submit(draft, parts, selection, capture) {
      if (draft.mode !== "shell") return false;
      await page.client.actions.send(
        target,
        {
          kind: "shell",
          command: parts.flatMap((part) =>
            part.kind === "text" ? [part.text] : []
          )
            .join("\n"),
          agent: selection.agent,
          model: selection.model,
        },
        "composer",
        capture,
      );
      return true;
    },
    submitted(draft, _selection, handled) {
      submittedLog.push({ input: draft.input, handled });
    },
  };

  const box = boundComposer(() => page, target, {
    clock: composerClock(environment),
    features: [slashFeature, shellFeature],
    selection: (draft) => effectiveSelection(draft, { agents, catalog }),
    ledgerAdmittable: (draft) =>
      draft.mode === "normal" && !parseSlash(draft.input),
    local(draft) {
      if (draft.mode !== "normal") return;
      const parsed = parseSlash(draft.input);
      if (!parsed) return;
      const id = hub.resolveSlash(parsed.command);
      if (!id || hub.metadata(id)?.kind === "submission") return;
      return async () => {
        await hub.run(id);
      };
    },
  });

  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        calls: host.calls.map(({ method, status }) => [method, status]),
        refusals: box.refusals,
        failures: box.failures,
      }),
      abort: () => host.violation(),
    });
  const enqueues = () =>
    host.callsTo("session.outbox.enqueue").map((call) =>
      call.params as OutboxInput
    );

  await story("commands and shell through submitComposerDraft", {
    host,
    cleanup: [
      () => page.close(),
      () => harness.dispose(),
      () => enterShell(),
    ],
  }, [
    step("open the session and choose agent, model and variant", async () => {
      await page.start();
      await wait(() => host.connected === 1, "welcomed socket");
      server.baseline();
      assert(page.client.navigation.requestOpen(target));
      await wait(() => {
        const { state } = page.client.session;
        return state.selection?.sessionID === target.sessionID &&
          state.continuity === "ready" && !state.loading;
      }, "session ready");
      box.edit((current) => ({
        ...current,
        agent: "reviewer",
        model: { provider: "fake2", model: "scripted" },
        variant: "high",
      }));
    }),
    step("slash command sends kind=command with full selection", async () => {
      box.write("/probe inline args\ncontinued");
      await outcome(box.send(), "slash command send");
      await wait(
        () => enqueues().length === 1 && box.held().length === 0,
        "slash receipt",
      );
      const sent = enqueues()[0] as OutboxCommand;
      assertEquals(sent.kind, "command");
      assertEquals(sent.command, "probe");
      assertEquals(sent.arguments, "inline args\ncontinued");
      assertEquals(sent.agent, "reviewer");
      assertEquals(sent.model, { provider: "fake2", model: "scripted" });
      assertEquals(sent.variant, "high");
      assertEquals(box.text(), "");
      assertEquals(submittedLog, [{
        input: "/probe inline args\ncontinued",
        handled: true,
      }]);
      assertEquals(host.callsTo("tasks.promote"), []);
      assertEquals(host.callsTo("tasks.create"), []);
    }),
    step(
      "local command runs during a held send; next draft waits until settled",
      async () => {
        box.write("First normal prompt");
        const inFlight = box.send();
        await wait(() => heldNormal.started, "normal enqueue held at host");
        assertEquals(box.text(), "");
        // Local command runs even while the previous send is still pending.
        box.write("/prompt.shell.enter");
        const localWork = box.send("enter");
        environment.advance(250);
        await outcome(localWork, "local enter-shell command");
        assertEquals(box.draft().mode, "shell");
        assertEquals(box.text(), "");
        // Typing a shell draft while the previous send is still held is refused.
        box.write("echo PICKER-SHELL");
        assertEquals(box.action.state.available, false);
        assertEquals(box.action.state.reason, "Previous message still sending");
        await outcome(box.send(), "refused while previous send held");
        assertEquals(
          box.refusals.at(-1)?.reason,
          "Previous message still sending",
        );
        assertEquals(box.text(), "echo PICKER-SHELL");
        assertEquals(enqueues().length, 2);
        heldNormal.release();
        await outcome(inFlight, "held normal send settles");
        assertEquals(box.text(), "echo PICKER-SHELL");
        assertEquals(box.draft().mode, "shell");
        assertEquals(submittedLog.at(-1), {
          input: "First normal prompt",
          handled: false,
        });
      },
    ),
    step("shell command sends kind=shell and omits variant", async () => {
      box.edit((current) => ({
        ...current,
        agent: "reviewer",
        model: { provider: "fake2", model: "scripted" },
        variant: "high",
      }));
      assertEquals(
        Object.hasOwn(
          effectiveSelection(box.draft(), { agents, catalog }).input,
          "variant",
        ),
        false,
      );
      await outcome(box.send(), "shell command send");
      await wait(
        () => enqueues().length === 3 && box.held().length === 0,
        "shell receipt",
      );
      const shell = enqueues()[2] as OutboxShell;
      assertEquals(shell.kind, "shell");
      assertEquals(shell.command, "echo PICKER-SHELL");
      assertEquals(shell.agent, "reviewer");
      assertEquals(shell.model, { provider: "fake2", model: "scripted" });
      assertEquals(Object.hasOwn(shell, "variant"), false);
      assertEquals(box.text(), "");
      assertEquals(host.callsTo("tasks.promote"), []);
      assertEquals(host.callsTo("tasks.create"), []);
    }),
    step(
      "offline: slash and shell are refused and keep the draft",
      async () => {
        host.stopServer();
        await wait(
          () => page.client.sidecars.state.list[0].status === "reconnecting",
          "server loss noticed",
        );
        box.edit((current) => ({
          ...current,
          mode: "normal",
          input: "/probe offline",
        }));
        assertEquals(box.action.state.available, false);
        assertEquals(box.action.state.reason, "Reconnecting - message kept");
        await outcome(box.send(), "offline slash refused");
        assertEquals(box.text(), "/probe offline");
        box.edit((current) => ({
          ...current,
          mode: "shell",
          input: "echo offline",
        }));
        assertEquals(box.action.state.available, false);
        assertEquals(box.action.state.reason, "Reconnecting - message kept");
        await outcome(box.send(), "offline shell refused");
        assertEquals(box.text(), "echo offline");
        assertEquals(enqueues().length, 3);
        assertEquals(box.failures, []);
      },
    ),
  ]);
});
