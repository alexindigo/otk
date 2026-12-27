// SPDX-License-Identifier: LGPL-3.0-only
/** Drafts survive switching sessions and reloading; a failed synchronous
 * prompt write keeps the draft in the composer without sending and Retry
 * persists it as a draft without sending; and after a reload or closed tab
 * with a lost enqueue receipt, `storage.reconcile` retires an already-admitted
 * prompt without resending and automatically re-enqueues an absent prompt once
 * under its original message ID.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - composer/prompt-write-failure
 *   `composer.failed-prompt-write-keeps-the-draft-and-retry-does-not-send`:
 *   when sessionStorage rejects the synchronous `sending` write, the draft
 *   stays in the composer, nothing is enqueued, an error with Retry is
 *   reported, and clicking Retry persists the draft without sending.
 * - composer/custody-resume `dropped Send is delivered once after reload`,
 *   `lost acknowledgement is not sent twice after reload`, and `closed tab's
 *   Send is delivered by the next tab`: a lost receipt reconciles via
 *   `storage.reconcile` — `"current"` retires local custody without a second
 *   enqueue, while `"absent"` re-enqueues once under the same message ID
 *   (including in a new tab on shared localStorage), with no failure report.
 * - composer/send-queue `composer.enqueue-receipt-lost-before-reload`: an
 *   exact-ID `storage.reconcile` outbox probe hands off the queued item and
 *   retires browser custody without resending.
 * - composer/pending-send-lifecycle
 *   `composer.pending-native-message-commits-before-send-acknowledgement`:
 *   when the native user message arrives before the enqueue receipt, one bubble
 *   commits under its own message ID and the composer stays empty.
 */
import { assert, assertEquals } from "@std/assert";
import { type Selection, sessionKey } from "@otk/client";
import {
  type OutboxPrompt,
  promptTextBlocks,
  type StorageProbe,
  type StorageReconcileState,
} from "@otk/protocol";
import {
  manualEnvironment,
  MemoryStorage,
} from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { boundComposer } from "../kit/composer.ts";
import { FakeHost, type HostCall } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const first: Selection = { sidecarId: "local", sessionID: "tstv1-draft-a" };
const second: Selection = { sidecarId: "local", sessionID: "tstv1-draft-b" };
const firstKey = sessionKey(first.sidecarId, first.sessionID);

Deno.test("drafts survive switch, reload, write failure and lost enqueue receipts", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: first.sessionID }, { id: second.sessionID }],
    tasks: { task: [first.sessionID, second.sessionID] },
    opened: [first.sessionID, second.sessionID],
  });

  const committedIDs = new Set<string>();
  const committedPrompts = new Map<string, OutboxPrompt>();
  const heldCommitted = host.hold("session.outbox.enqueue", {
    match: (params) =>
      (params as OutboxPrompt).parts.some((p) =>
        p.kind === "text" && p.text === "Committed before reload"
      ),
    times: 1,
    reply: (call) => ({
      result: {
        messageID: (call.params as OutboxPrompt).messageID,
        state: { phase: "admitted" },
      },
    }),
  });
  const heldDropped = host.hold("session.outbox.enqueue", {
    match: (params) =>
      (params as OutboxPrompt).parts.some((p) =>
        p.kind === "text" && p.text === "Dropped before server"
      ),
    times: 1,
    reply: (call) => ({
      result: {
        messageID: (call.params as OutboxPrompt).messageID,
        state: { phase: "admitted" },
      },
    }),
  });
  const heldNativeFirst = host.hold("session.outbox.enqueue", {
    match: (params) =>
      (params as OutboxPrompt).parts.some((p) =>
        p.kind === "text" && p.text === "Commit by identity before ack"
      ),
    times: 1,
    reply: (call) => ({
      result: {
        messageID: (call.params as OutboxPrompt).messageID,
        state: { phase: "admitted" },
      },
    }),
  });
  host
    .on("session.outbox.enqueue", {
      reply: (call) => {
        const prompt = call.params as OutboxPrompt;
        committedIDs.add(prompt.messageID);
        committedPrompts.set(prompt.messageID, prompt);
        return {
          result: {
            messageID: prompt.messageID,
            state: { phase: "admitted" },
          },
        };
      },
    })
    .on("storage.reconcile", {
      reply: (call) => {
        const { probes } = call.params as { probes: StorageProbe[] };
        const result: StorageReconcileState[] = probes.map((probe) => {
          if (probe.kind === "session") return { state: "current" };
          if (probe.kind === "outbox" && committedIDs.has(probe.messageID)) {
            const prompt = committedPrompts.get(probe.messageID)!;
            return {
              state: "current",
              outbox: {
                state: { phase: "waiting", reason: "current-reply" },
                item: {
                  messageID: prompt.messageID,
                  createdAt: 1,
                  parts: prompt.parts,
                  intent: "queue",
                  recallable: true,
                  state: { phase: "waiting", reason: "current-reply" },
                },
              },
            };
          }
          return { state: "absent" };
        });
        return { result };
      },
    });

  const open = (env = environment) =>
    clientPage({ environment: env, host, history });
  let page = open();
  let boxA = boundComposer(() => page, first);
  let boxB = boundComposer(() => page, second);

  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        selection: page.client.session.state.selection,
        heldA: boxA.held(),
        heldB: boxB.held(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const connect = async (socket: number) => {
    await page.start();
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const openTarget = async (target: Selection) => {
    assert(page.client.navigation.requestOpen(target));
    await wait(() => {
      const { state } = page.client.session;
      return state.selection?.sessionID === target.sessionID &&
        state.continuity === "ready" && !state.loading;
    }, `session ${target.sessionID}`);
  };
  const enqueues = () =>
    host.callsTo("session.outbox.enqueue").map((call: HostCall) =>
      call.params as OutboxPrompt
    );
  const shown = () =>
    page.client.session.state.content.messages.map(({ id }) => id);

  let committedID = "", droppedID = "", nativeFirstID = "";

  await story(
    "draft custody across switch, reload, write failure and reconcile",
    {
      host,
      cleanup: [() => page.close()],
    },
    [
      step(
        "drafts and choices stay separate across switch and reload",
        async () => {
          await connect(1);
          await openTarget(first);
          boxA.edit((draft) => ({
            ...draft,
            input: "Draft in A",
            agent: "reviewer",
          }));
          await openTarget(second);
          boxB.write("Draft in B");
          await openTarget(first);
          assertEquals(boxA.text(), "Draft in A");
          assertEquals(boxA.draft().agent, "reviewer");
          assertEquals(boxB.text(), "Draft in B");

          page.close();
          page = open();
          await connect(2);
          await wait(
            () =>
              page.client.session.state.selection?.sessionID ===
                first.sessionID &&
              page.client.session.state.continuity === "ready" &&
              !page.client.session.state.loading,
            "reloaded first session",
          );
          assertEquals(boxA.text(), "Draft in A");
          assertEquals(boxA.draft().agent, "reviewer");
          assertEquals(boxB.text(), "Draft in B");
        },
      ),
      step(
        "failed synchronous prompt write keeps the draft and Retry does not send",
        async () => {
          const storage = environment.areas.sessionStorage;
          const originalSetItem = storage.setItem.bind(storage);
          let failedSendingKey: string | undefined;
          storage.setItem = (storageKey: string, value: string) => {
            if (
              storageKey.includes('/input/["prompts",') &&
              value.includes('["phase",["value","sending"]]')
            ) {
              failedSendingKey = storageKey;
              throw new DOMException(
                "Prompt storage quota exceeded",
                "QuotaExceededError",
              );
            }
            originalSetItem(storageKey, value);
          };
          try {
            await outcome(boxA.send(), "send blocked by storage quota");
          } finally {
            storage.setItem = originalSetItem;
          }
          assert(failedSendingKey, "synchronous sending write was attempted");
          assertEquals(boxA.text(), "Draft in A");
          assertEquals(enqueues().length, 0);
          assertEquals(shown(), []);
          const failure = page.client.reload.failure();
          assert(failure, "reload reports the write failure with Retry");
          failure.retry();
          assertEquals(page.client.reload.failure(), undefined);
          const persisted = storage.getItem(failedSendingKey!) ?? "";
          assert(persisted.includes("Draft in A"));
          assert(persisted.includes('["phase",["value","draft"]]'));
          assertEquals(boxA.text(), "Draft in A");
          assertEquals(enqueues().length, 0);
        },
      ),
      step(
        "lost receipt before reload: current retires once, absent re-enqueues under same ID",
        async () => {
          committedID = boxA.write("Committed before reload");
          const firstSend = boxA.send();
          await wait(
            () => heldCommitted.started,
            "committed enqueue at server",
          );
          // Server committed it, but the receipt is held when the page reloads.
          const committedCall = enqueues().find((p) =>
            p.messageID === committedID
          )!;
          committedIDs.add(committedID);
          committedPrompts.set(committedID, committedCall);
          assertEquals(boxA.text(), "");
          boxA.write("Newer draft typed after Send");

          await openTarget(second);
          droppedID = boxB.write("Dropped before server");
          const secondSend = boxB.send();
          await wait(() => heldDropped.started, "dropped enqueue sent");
          // Pretend the frame never reached OTK: it is not in committedIDs.
          assertEquals(boxB.text(), "");

          // Reload the page before either receipt arrives.
          firstSend.catch(() => {});
          secondSend.catch(() => {});
          page.close();
          heldCommitted.close();
          heldDropped.close();

          page = open();
          boxA = boundComposer(() => page, first);
          boxB = boundComposer(() => page, second);
          await connect(3);
          // Wait for storage.reconcile to settle both records.
          await wait(
            () =>
              enqueues().filter((p) => p.messageID === droppedID).length ===
                2 &&
              boxA.held().every((r) => r.id !== committedID) &&
              boxB.held().every((r) => r.id !== droppedID),
            "reconciled committed and re-enqueued absent prompt",
          );
          // Committed prompt was NOT resent; dropped prompt was re-enqueued once under same ID.
          assertEquals(
            enqueues().filter((p) => p.messageID === committedID).length,
            1,
          );
          assertEquals(
            enqueues().filter((p) => p.messageID === droppedID).length,
            2,
          );
          assertEquals(boxA.text(), "Newer draft typed after Send");
          assertEquals(page.reports, []);
          await openTarget(first);
          await wait(
            () =>
              page.client.actions.ledger(first)
                .view(committedID, "Committed before reload")?.actions.recall
                .enabled,
            "reconciled committed item adopted as queued bubble",
          );
        },
      ),
      step(
        "a closed tab's held Send is delivered by a fresh tab on shared localStorage",
        async () => {
          // Simulate closing the tab while a Send is held locally (fresh sessionStorage,
          // same localStorage as a new browser tab).
          host.stopServer();
          await wait(
            () => page.client.sidecars.state.list[0].status === "reconnecting",
            "offline before tab close",
          );
          const tabID = boxA.write("Deliver after tab closes");
          await outcome(boxA.send(), "held locally before tab close");
          assertEquals(boxA.text(), "");
          assertEquals(
            enqueues().filter((p) => p.messageID === tabID).length,
            0,
          );
          page.close();

          // New tab: fresh sessionStorage, shared localStorage.
          const nextTabEnv = manualEnvironment({
            now: environment.now() + 1_000,
            areas: {
              localStorage: environment.areas.localStorage,
              sessionStorage: new MemoryStorage(),
            },
          });
          host.startServer();
          page = open(nextTabEnv);
          boxA = boundComposer(() => page, first);
          boxB = boundComposer(() => page, second);
          await connect(4);
          await wait(
            () =>
              enqueues().filter((p) => p.messageID === tabID).length === 1 &&
              boxA.held().every((r) => r.id !== tabID),
            "new tab delivers closed tab's Send once",
          );
          assertEquals(page.reports, []);
        },
      ),
      step(
        "native message arriving before enqueue ack commits under its exact ID",
        async () => {
          await openTarget(first);
          nativeFirstID = boxA.write("Commit by identity before ack");
          const inFlight = boxA.send();
          await wait(
            () => heldNativeFirst.started,
            "native-first enqueue held",
          );
          assertEquals(boxA.text(), "");
          host.publish(first.sessionID, {
            t: "content",
            sessionID: first.sessionID,
            clock: { epoch: "story", seq: 1 },
            event: {
              op: "message.upsert",
              message: {
                id: nativeFirstID,
                sessionID: first.sessionID,
                role: "user",
                time: { created: 2 },
                parts: [{
                  id: `${nativeFirstID}-text`,
                  kind: "text",
                  blocks: promptTextBlocks("Commit by identity before ack"),
                  synthetic: false,
                }],
              },
            },
          });
          await wait(
            () =>
              shown().filter((id) => id === nativeFirstID).length === 1 &&
              page.client.session.transcripts.get(first)?.projection.committed(
                  nativeFirstID,
                ) === true,
            "committed in place before ack",
          );
          heldNativeFirst.release();
          await outcome(inFlight, "late enqueue ack settles cleanly");
          await drain();
          assertEquals(
            shown().filter((id) => id === nativeFirstID),
            [nativeFirstID],
          );
          assertEquals(boxA.text(), "");
          assertEquals(
            page.client.drafts.prompts?.draft(firstKey),
            undefined,
          );
        },
      ),
    ],
  );
});
