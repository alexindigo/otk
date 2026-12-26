// SPDX-License-Identifier: LGPL-3.0-only
/** Native accepting a prompt and native finishing its run are separate facts.
 * They reach core in either order, and neither stands in for the other. */
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import type {
  ContentSession,
  IndexMetadata,
  LedgerState,
  PromptInput,
  PromptReceipt,
  RequestEvent,
  RequestRef,
  TerminalOutcome,
} from "@otk/protocol";
import {
  OtkDb,
  promptLedgerMigrations,
  PromptLedgerStore,
  Requests,
  requestsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  IndexStore,
  InstanceRegistry,
  PromptLedger,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { cfg, fixture } from "../../unit/core/support.ts";
import { Gate } from "../kit/gate.ts";
import { step, story } from "../kit/story.ts";
import { eventually } from "../kit/waits.ts";

const sessionID = "tstv1-story";
const directory = "/story";
const early = "msg_completesbeforereceipt";
const later = "msg_receiptbeforecompletion";

const session: ContentSession = {
  id: sessionID,
  directory,
  projectID: "project",
  title: "Story",
  archived: false,
  time: { created: 1, updated: 1 },
};

/** The native service: it answers each prompt only when the story says so. */
function scriptedHarness(changed: () => void) {
  const prompts: PromptInput[] = [];
  const answers = new Map<string, Gate<PromptReceipt>>();
  const answer = (messageID: string) => {
    let gate = answers.get(messageID);
    if (!gate) answers.set(messageID, gate = new Gate(messageID));
    return gate;
  };
  const harness: Harness = {
    core: {
      kind: "scripted",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: (ids) =>
        Promise.resolve(ids.map((id) => ({ id, directory }))),
      getSession: () => Promise.resolve(session),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "story" }),
      listMessages: (id) =>
        Promise.resolve(fixturePage(id, [], undefined, session)),
      createSession: () => Promise.resolve(session),
    },
    capabilities: {
      prompt: {
        delivery: {
          queue: "native",
          steer: true,
          recall: "native-pending",
          interruptScope: "session-and-attached-work",
          commandIdentity: false,
          shellPrompt: false,
        },
        prompt(input) {
          prompts.push(input);
          const receipt = answer(input.messageID!).wait();
          changed();
          return receipt;
        },
        abort: () => Promise.resolve(),
      },
    },
  };
  return {
    harness,
    prompts,
    answer,
    /** Abandon unanswered prompts, so core can stop after a failed step. */
    close() {
      for (const gate of answers.values()) if (!gate.settled) gate.close();
    },
  };
}

/** Core's real owners over one state directory; build it again to restart. */
async function startCore(
  root: string,
  harness: Harness,
  changed: () => void,
) {
  const db = new OtkDb(root, [
    requestsMigrations,
    sessionOwnersMigrations,
    promptLedgerMigrations,
  ], { busyms: 5000 });
  const instances = new InstanceRegistry(
    { id: "host", kind: "scripted" },
    harness,
  );
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const registry = new RpcRegistry(harness, db);
  const index = new IndexStore();
  index.bindProjectOwners(ownership, "host");
  const failures: unknown[] = [];
  const ledger = new PromptLedger(
    registry,
    index,
    (cause) => void failures.push(cause),
  );
  registry.bindSessions(instances, ownership);
  const receipts = new Requests(db);
  const coordinator = new RequestCoordinator({
    registry,
    receipts,
    policy: cfg().requests,
  });
  await coordinator.start();
  const view = { epoch: 0, selected: sessionID, crumbs: [], rows: [] };
  const releases = [
    ledger.open(() => view).listen(changed),
    index.observe(changed),
  ];
  return {
    db,
    index,
    ledger,
    receipts,
    coordinator,
    failures,
    prompt: (messageID: string) =>
      new PromptLedgerStore<LedgerState>(db).get(sessionID, messageID),
    async stop() {
      for (const release of releases) release();
      ledger.close();
      await coordinator.stop();
      await db.close();
    },
  };
}

/** One browser connection: it records the request events core sends it. */
function connection(id: string, changed: () => void) {
  const events: RequestEvent[] = [];
  const closed = new AbortController();
  return {
    events,
    close: () => closed.abort(),
    recipient: {
      send(event: RequestEvent) {
        events.push(event);
        changed();
      },
      lease: { id, signal: closed.signal, defer() {} },
    },
    result(ref: RequestRef) {
      const event = events.findLast((event) =>
        event.t === "request.result" && event.ref.key === ref.key
      );
      return event?.t === "request.result" ? event.outcome : undefined;
    },
  };
}

function metadata(
  status: IndexMetadata["status"],
  activity: IndexMetadata["activity"],
): IndexMetadata {
  return {
    id: sessionID,
    directory,
    projectID: "project",
    title: "Story",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status,
    activityAuthority: "current",
    activity,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

test("native completion and request acceptance are independent facts", async () => {
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };
  const native = scriptedHarness(changed);
  const root = await fixture();
  let core = await startCore(root, native.harness, changed);
  const first = connection("first", changed);
  const second = connection("second", changed);

  const wait = <T>(read: () => T, awaited: string) =>
    eventually(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      read,
      awaited,
      {
        observe: () => ({
          early: core.prompt(early)?.state,
          later: core.prompt(later)?.state,
          prompts: native.prompts.map(({ messageID }) => messageID),
          failures: core.failures.map(String),
        }),
      },
    );
  const refs = new Map<string, RequestRef>();
  const enqueue = (messageID: string, to = first) => {
    let ref = refs.get(messageID);
    if (!ref) {
      ref = {
        id: crypto.randomUUID(),
        clientID: "11111111-1111-4111-8111-111111111111",
        key: crypto.randomUUID(),
        window: core.coordinator.window().id,
      };
      refs.set(messageID, ref);
    }
    return core.coordinator.accept("local", {
      t: "request",
      ref,
      method: "session.outbox.enqueue",
      params: {
        sessionID,
        messageID,
        mode: "normal",
        delivery: "idle",
        parts: [{ kind: "text", text: `text of ${messageID}` }],
      },
    }, to.recipient);
  };
  const accepted = (messageID: string) => ({
    ok: true as const,
    result: { messageID, state: { phase: "admitted" as const } },
  });
  /** The stored receipt of a request. */
  const receipt = (messageID: string) => {
    const ref = refs.get(messageID)!;
    return core.receipts.get({
      principal: "local",
      client_id: ref.clientID,
      intent_key: ref.key,
    })?.state;
  };
  /** What native publishes when it takes a prompt out of its inbox. */
  const nativeStarts = (messageID: string) => {
    core.index.upsertMetadata(metadata("busy", {
      work: { keys: [`run:${messageID}`], fresh: true },
    }));
    core.ledger.content(sessionID, {
      op: "message.upsert",
      message: {
        id: messageID,
        sessionID,
        role: "user",
        time: { created: 1 },
        parts: [],
      },
    });
  };
  const nativeFinishes = (
    messageID: string,
    terminal: number,
    outcome: TerminalOutcome,
  ) =>
    core.index.upsertMetadata(metadata("idle", {
      terminal,
      runID: messageID,
      outcome,
      terminalOrigin: "live",
      completion: { pending: [], confirmed: terminal },
    }));
  /** The verdict every lamp and row is derived from. */
  const verdict = () => {
    const row = core.index.getMetadata(sessionID)!;
    const { state, terminal, settlement } = new SessionSupervision().session(
      row,
      0,
    );
    return { status: row.status, state, terminal, end: settlement?.outcome };
  };
  const shown = () =>
    core.ledger.frame(sessionID).items.map((item) => [
      item.messageID,
      item.state.phase,
    ]);
  const handed = () => native.prompts.map(({ messageID }) => messageID);
  const finishedEarly = {
    status: "idle",
    state: "finishedUnseen",
    terminal: 100,
    end: "succeeded",
  } as const;

  await story("native completion and request acceptance", {
    revisions: () => ({ early: core.prompt(early), later: core.prompt(later) }),
    cleanup: [() => core.stop(), native.close],
  }, [
    step("OTK accepts the prompt while native has not answered", async () => {
      core.index.upsertMetadata(metadata("idle", undefined));
      core.ledger.start(core.coordinator, "local");
      await enqueue(early);
      await wait(() => first.result(refs.get(early)!), "the request's result");
      await wait(() => native.answer(early).started, "the prompt at native");
      assertEquals(first.result(refs.get(early)!), accepted(early));
      assertEquals(receipt(early), "succeeded");
      assertEquals(handed(), [early]);
      assertEquals(native.prompts[0].parts, [
        { kind: "text", text: `text of ${early}` },
      ]);
      assertEquals(core.prompt(early)?.state, {
        phase: "handed",
        evidence: "in-flight",
      });
      assertEquals(verdict().state, "none", "acceptance is not work");
    }),
    step("native runs and finishes it before answering", async () => {
      nativeStarts(early);
      assertEquals(core.prompt(early)?.state, {
        phase: "started",
        evidence: "native-promotion",
      });
      assertEquals(verdict().state, "working");
      assertEquals(shown(), [[early, "started"]]);
      nativeFinishes(early, 100, "succeeded");
      await wait(() => shown().length === 0, "the finished prompt to leave");
      assertEquals(verdict(), finishedEarly);
      assertEquals(native.answer(early).state, "started", "still unanswered");
    }),
    step("the late native answer changes nothing", async () => {
      native.answer(early).release({ messageID: early, state: "queued" });
      await core.coordinator.idle();
      assertEquals(core.prompt(early)?.state, {
        phase: "started",
        evidence: "native-promotion",
      });
      assertEquals(shown(), []);
      assertEquals(verdict(), finishedEarly);
      assertEquals(handed(), [early]);
      // Storage refuses to reopen a started prompt; core must not even try.
      assertEquals(core.failures, []);
    }),
    step("native accepts the next prompt without running it", async () => {
      await enqueue(later);
      await wait(() => native.answer(later).started, "the prompt at native");
      native.answer(later).release({
        messageID: later,
        state: "queued",
        ahead: ["notification"],
      });
      await wait(
        () => core.prompt(later)?.state.phase === "accepted",
        "native's admission",
      );
      assertEquals(core.prompt(later)?.state, {
        phase: "accepted",
        evidence: "native-inbox",
        ahead: ["notification"],
      });
      assertEquals(shown(), [[later, "accepted"]]);
      assertEquals(verdict(), finishedEarly, "acceptance is not completion");
    }),
    step(
      "its run fails: the outcome is the run's, not the request's",
      async () => {
        nativeStarts(later);
        nativeFinishes(later, 200, "failed");
        await wait(() => shown().length === 0, "the failed run to settle");
        assertEquals(verdict(), {
          status: "idle",
          state: "needsYou",
          terminal: 200,
          end: "failed",
        });
        assertEquals(core.prompt(later)?.state.phase, "started");
        assertEquals(receipt(later), "succeeded");
      },
    ),
    step(
      "a reconnected browser repeats a request: same receipt, no resend",
      async () => {
        first.close();
        const before = first.events.length;
        await enqueue(early, second);
        await wait(
          () => second.result(refs.get(early)!),
          "the repeated result",
        );
        await core.coordinator.idle();
        const [admission] = second.events;
        assert(admission.t === "request.accepted" && admission.replayed);
        assertEquals(second.result(refs.get(early)!)?.ok, true);
        assertEquals(
          first.events.length,
          before,
          "the closed socket is silent",
        );
        assertEquals(handed(), [early, later]);
      },
    ),
    step(
      "core restarts on the same storage: nothing is handed over again",
      async () => {
        await core.stop();
        core = await startCore(root, native.harness, changed);
        core.index.upsertMetadata(metadata("idle", undefined));
        core.ledger.start(core.coordinator, "local");
        await core.coordinator.idle();
        assertEquals(
          [early, later].map((
            id,
          ) => [core.prompt(id)?.state.phase, receipt(id)]),
          [["started", "succeeded"], ["started", "succeeded"]],
        );
        assertEquals(handed(), [early, later]);
        assertEquals(core.failures, []);
      },
    ),
  ]);
});
