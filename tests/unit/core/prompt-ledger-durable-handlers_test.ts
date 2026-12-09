// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type LedgerState,
  type RequestEvent,
  type RequestRef,
} from "@otk/protocol";
import { PromptLedgerReads, requestReadProjections } from "@otk/store";
import { PromptLedger } from "../../../core/features/prompt-ledger/ledger.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { DurableStorageRequests } from "../../../core/requests/storage.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { cfg } from "../../support/config.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";

test("one real writer publishes Send custody, fences native handoff and joins native Recall to the receipt", async function durablePromptHandlers() {
  const statePath = await tempDir("prompt-handlers-");
  const sessionID = "tstv1-session", messageID = "msg_aaaaaaaaaaaaaaaaaaaaaa";
  let ledger: PromptLedger | undefined;
  const acknowledged: string[] = [];
  const store = await openApplicationDurableStore({
    statePath,
    busyms: 5000,
    reads: (queries) => ({
      promptLedger: new PromptLedgerReads<LedgerState>(queries, statePath),
      requests: requestReadProjections(queries),
    }),
    apply(publication) {
      acknowledged.push(publication.name);
      ledger?.applyAcknowledged(publication);
      return undefined;
    },
  });
  let posts = 0, cancels = 0;
  const postedStates: (LedgerState | undefined)[] = [];
  const diagnostics: unknown[] = [];
  const native = stub({
    prompt: {
      delivery: {
        queue: "native",
        steer: true,
        recall: "native-pending",
        interruptScope: "session-and-attached-work",
        commandIdentity: false,
        shellPrompt: false,
      },
      prompt: (input) => {
        posts++;
        postedStates.push(
          store.read.promptLedger.get(sessionID, messageID)?.state,
        );
        return Promise.resolve({
          state: "queued",
          messageID: input.messageID!,
        });
      },
      withdraw: () => {
        cancels++;
        return Promise.resolve({ state: "withdrawn" });
      },
      abort: () => Promise.resolve(),
    },
  });
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap({
    get: (id) => id === sessionID ? "host" : undefined,
    placement: () => undefined,
  }, () => {});
  const index = new IndexStore();
  index.bindProjectOwners(ownership, "host");
  const rpc = new RpcRegistry(native, undefined);
  rpc.bindSessions(instances, ownership);
  const receipts = new DurableStorageRequests(
    new DurableRequestRepository(store),
  );
  const coordinator = new RequestCoordinator({
    registry: rpc,
    receipts,
    policy: cfg().requests,
  });
  try {
    ledger = await PromptLedger.openDurable(rpc, index, {
      statePath,
      read: store.read,
      execute: store.execute.bind(store),
    }, (cause) => diagnostics.push(cause));
    await coordinator.start();
    const draft = { sessionID, messageID };
    const clientID = crypto.randomUUID();
    const window = coordinator.window().id;
    const controller = new AbortController();
    const freshRef = function newPromptRef(): RequestRef {
      return {
        clientID,
        window,
        key: crypto.randomUUID(),
        id: crypto.randomUUID(),
      };
    };
    const exchange = async function exchangePrompt(
      label: string,
      method: "session.outbox.enqueue" | "session.outbox.recall",
      params: Record<string, unknown>,
      ref: RequestRef,
    ) {
      const result = Promise.withResolvers<
        Extract<RequestEvent, { t: "request.result" | "request.rejected" }>
      >();
      await coordinator.accept("user", {
        t: "request",
        ref,
        method,
        params,
      }, {
        send(event) {
          if (event.t === "request.result" || event.t === "request.rejected") {
            result.resolve(event);
          }
        },
        lease: { id: "prompt-fixture", signal: controller.signal, defer() {} },
      });
      const response = await bounded(label, result.promise);
      assertEquals(response.ref, ref, label);
      return response;
    };
    const submit = async function submitPrompt(
      label: string,
      method: "session.outbox.enqueue" | "session.outbox.recall",
      params: Record<string, unknown>,
      ref = freshRef(),
    ) {
      const response = await exchange(label, method, params, ref);
      if (response.t === "request.rejected") {
        throw new Error(`${label}: ${response.t} ${response.error.code}`);
      }
      assert(response.outcome.ok, JSON.stringify(response));
      const receipt = receipts.get({
        principal: "user",
        client_id: clientID,
        intent_key: ref.key,
      });
      assertEquals(receipt?.state, "succeeded");
      assertEquals(receipt?.window_id, ref.window);
      assertEquals(receipt?.seq, response.seq);
      return response.outcome.result;
    };
    assertEquals(
      await submit("send", "session.outbox.enqueue", {
        ...draft,
        mode: "normal",
        parts: [{ kind: "text", text: "keep my input" }],
      }),
      { messageID, state: { phase: "admitted" } },
    );
    assertEquals(ledger.frame(sessionID).items[0]?.parts, [{
      kind: "text",
      text: "keep my input",
    }]);
    const accepted = Promise.withResolvers<void>();
    const unlisten = ledger.open(() => ({
      epoch: 1,
      selected: sessionID,
      crumbs: [],
      rows: [],
    })).listen((frame) => {
      if (
        frame.t === "session.outbox" &&
        frame.items.some(({ state }) => state.phase === "accepted")
      ) accepted.resolve();
    });
    try {
      ledger.start(coordinator, "user");
      await bounded("native acceptance", accepted.promise);
      assertEquals(posts, 1);
      assertEquals(postedStates, [{ phase: "handed", evidence: "in-flight" }]);
      const recall = freshRef();
      assertEquals(
        await submit("first-recall", "session.outbox.recall", draft, recall),
        {
          recalled: true,
        },
      );
      assertEquals(ledger.frame(sessionID).items, []);
      const wrongWindow = await exchange(
        "wrong-window-recall",
        "session.outbox.recall",
        draft,
        {
          ...recall,
          window: coordinator.window().id,
          id: crypto.randomUUID(),
        },
      );
      assert(wrongWindow.t === "request.rejected");
      assertEquals(wrongWindow.error.code, "request.conflict");
      assertEquals(
        await submit("replay-recall", "session.outbox.recall", draft, {
          ...recall,
          id: crypto.randomUUID(),
        }),
        {
          recalled: true,
        },
      );
      assertEquals([posts, cancels], [1, 1]);
      assertEquals(
        acknowledged.filter((name) => name === "session.outbox.recall").length,
        1,
      );
      assertEquals(diagnostics, []);
    } finally {
      unlisten();
    }
  } finally {
    ledger?.close();
    await coordinator.stop();
    await store.close();
  }
});
