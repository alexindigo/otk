// SPDX-License-Identifier: LGPL-3.0-only
import {
  type LedgerFact,
  ledgerFinal,
  ledgerLocal,
  type LedgerState,
  ledgerTransition,
  type OutboxID,
  type PublicFailure,
} from "@otk/protocol";
import type {
  LedgerInput,
  LedgerRow,
  PromptLedgerStore,
  ReceiptKey,
  RequestRecord,
  Requests,
  StoreWrite,
  WriterRegistry,
} from "@otk/store";
import { completeLocalTransaction } from "../../requests/local-completion.ts";
import type { MetadataReceipt } from "../../requests/policies.ts";
import { sameBranchAdmission } from "./branch.ts";
import { enqueued, recalled, retried } from "./receipts.ts";
import {
  ledgerRecallable,
  ledgerResendable,
  type ProjectionFacts,
  stoppedBeforeStart,
} from "./projection.ts";

type Data<T> = T extends object ? { [K in keyof T]: Data<T[K]> } : T;
type Row = LedgerRow<LedgerState>;
type Fence = { key: Data<ReceiptKey>; expectedSeq: number };
type Completion<I, R> = {
  input: Fence & Data<I>;
  result: {
    record: Data<RequestRecord>;
    value: Data<R>;
    change?: PromptChange;
  };
};
export const promptIdentityConflict =
  "That prompt identity already has different input.";

export type PromptChange = {
  sessionID: string;
  states?: { messageID: string; state: LedgerState }[];
  released?: string[];
  rejection?: { messageID: string; failure: Data<PublicFailure> };
  pulse: boolean;
};
type Admission = Pick<
  Row,
  | "sessionID"
  | "messageID"
  | "fingerprint"
  | "createdAt"
  | "state"
  | "blockedBoundary"
  | "consentBoundary"
>;
export function promptAdmission(row: Row): Admission {
  const {
    sessionID,
    messageID,
    fingerprint,
    createdAt,
    state,
    blockedBoundary,
    consentBoundary,
  } = row;
  return {
    sessionID,
    messageID,
    fingerprint,
    createdAt,
    state,
    blockedBoundary,
    consentBoundary,
  };
}
export function samePromptGeneration(
  expected: Admission,
  current?: Row,
): current is Row {
  return !!current && expected.fingerprint === current.fingerprint &&
    expected.createdAt === current.createdAt;
}
export type PromptFact = {
  expected: Admission;
  fact: LedgerFact;
  bind?: string;
  /** Native stream facts use the latest state of the same admission. */
  generationOnly?: boolean;
  rejection?: Data<PublicFailure>;
};

export type PromptCompletionCommands = {
  "session.outbox.enqueue": Completion<
    LedgerInput,
    { messageID: string; state: LedgerState }
  >;
  "session.outbox.consent": Completion<
    OutboxID & { boundary: string },
    { queued: boolean; messageID?: string }
  >;
  "session.outbox.recall": Completion<
    {
      sessionID: string;
      messages: string[];
      idle: boolean;
      native?: PromptFact;
    },
    { recalled: boolean }
  >;
  "session.outbox.retry": Completion<
    {
      expected: Admission;
      input: LedgerInput;
      facts: Pick<ProjectionFacts, "idle" | "checkable">;
    },
    { queued: boolean; messageID?: string }
  >;
};
export type PromptWriteCommands = PromptCompletionCommands & {
  "promptLedger.recover": { input: undefined; result: undefined };
  "promptLedger.fact": {
    input: Data<PromptFact>;
    result: PromptChange | undefined;
  };
  "promptLedger.stop": { input: { sessionID: string }; result: PromptChange };
};

export function recalledAlready(row: Row): boolean {
  return row.state.phase === "withdrawn" && row.state.by !== "discard";
}

function applyPromptFact(
  ledger: PromptLedgerStore<LedgerState>,
  tx: StoreWrite,
  { expected, fact, bind, generationOnly, rejection }: PromptFact,
): PromptChange | undefined {
  const { sessionID, messageID } = expected;
  const row = ledger.get(sessionID, messageID);
  if (
    !samePromptGeneration(expected, row) ||
    !generationOnly && !sameBranchAdmission(expected, row)
  ) return;
  const state = ledgerTransition(row.state, fact);
  if (
    JSON.stringify(row.state) === JSON.stringify(state) &&
    (bind === undefined || row.blockedBoundary === bind)
  ) return;
  const { changed, released } = ledger.applyRetainingReleased(row, state, {
    release: ledgerFinal(state),
    bind,
  }, tx);
  if (!changed) return;
  return {
    sessionID,
    states: [{ messageID, state }],
    released: released ? [released] : [],
    ...(rejection && { rejection: { messageID, failure: rejection } }),
    pulse: fact.type !== "hold" && fact.type !== "deferred",
  };
}

export function promptWriteRegistry(
  ledger: PromptLedgerStore<LedgerState>,
  requests: Requests,
): WriterRegistry<PromptWriteCommands> {
  function complete<R>(
    method: keyof PromptCompletionCommands,
    { key, expectedSeq }: Fence,
    tx: StoreWrite,
    receipt: MetadataReceipt<R>,
    run: () => { value: R; change?: PromptChange },
  ) {
    let change: PromptChange | undefined;
    const result = completeLocalTransaction(
      tx,
      () => {
        const result = run();
        change = result.change;
        return result.value;
      },
      receipt.encode,
      receipt.validate,
      (patch, scope) => {
        const record = requests.transition(key, expectedSeq, {
          ...patch,
          updated_at: Date.now(),
        }, scope);
        if (
          record.method !== method || record.execution !== "local"
        ) throw new Error("Receipt does not match prompt ledger command");
        return record;
      },
    );
    return { ...result, change };
  }
  return {
    "session.outbox.enqueue": function admitPrompt(
      { key, expectedSeq, ...input },
      tx,
    ) {
      return complete(
        "session.outbox.enqueue",
        { key, expectedSeq },
        tx,
        enqueued,
        () => {
          const state = ledger.admit(input, tx);
          if (!state) throw new Error(promptIdentityConflict);
          return {
            value: { messageID: input.messageID, state },
            change: { sessionID: input.sessionID, pulse: true },
          };
        },
      );
    },
    "session.outbox.consent": function consentToPrompt(input, tx) {
      return complete("session.outbox.consent", input, tx, retried, () => {
        const { sessionID, messageID, boundary } = input;
        const row = ledger.get(sessionID, messageID);
        const queued = !!row && row.blockedBoundary === boundary &&
          row.state.phase === "waiting" && row.state.reason === "consent" &&
          ledger.applyRetainingReleased(
            row,
            ledgerTransition(row.state, { type: "requeue" }),
            { release: false, expect: boundary },
            tx,
          ).changed;
        return {
          value: { queued },
          ...(queued && { change: { sessionID, pulse: true } }),
        };
      });
    },
    "session.outbox.recall": function recallPrompt(input, tx) {
      return complete("session.outbox.recall", input, tx, recalled, () => {
        const { sessionID, messages, idle, native } = input;
        if (native) {
          if (
            messages.length !== 1 || native.expected.sessionID !== sessionID ||
            native.expected.messageID !== messages[0]
          ) throw new Error("Native recall does not match requested prompt");
          const change = applyPromptFact(ledger, tx, native);
          const row = ledger.get(sessionID, messages[0]);
          return {
            value: {
              recalled: samePromptGeneration(native.expected, row) &&
                recalledAlready(row),
            },
            change,
          };
        }
        const rows = messages.flatMap((id) => {
          const row = ledger.get(sessionID, id);
          return row ? [row] : [];
        });
        if (rows.length !== messages.length) {
          return { value: { recalled: false } };
        }
        if (rows.every(recalledAlready)) return { value: { recalled: true } };
        if (
          rows.some((row) =>
            row.state.phase === "accepted" ||
            !ledgerRecallable(row.state, {
              idle,
              delivery: { recall: "before-handoff" },
            })
          )
        ) return { value: { recalled: false } };
        const states = [], released = [];
        for (const row of rows) {
          const state = ledgerTransition(row.state, {
            type: "withdrawn",
            by: "recall",
          });
          const result = ledger.applyRetainingReleased(row, state, {
            release: true,
          }, tx);
          states.push({ messageID: row.messageID, state });
          if (result.released) released.push(result.released);
        }
        return {
          value: { recalled: true },
          change: { sessionID, states, released, pulse: true },
        };
      });
    },
    "session.outbox.retry": function retryPrompt(command, tx) {
      return complete("session.outbox.retry", command, tx, retried, () => {
        const { expected, facts, input } = command;
        const { sessionID, messageID } = expected;
        const current = ledger.get(sessionID, messageID);
        if (
          !samePromptGeneration(expected, current) || !current.payloadRef ||
          !ledgerResendable(
            current.state,
            facts,
            ledger.successor(sessionID, messageID),
          )
        ) return { value: { queued: false } };
        if (
          !ledger.admit({
            ...input,
            sessionID,
            intent: current.intent,
            kind: current.kind,
            linkedTo: messageID,
          }, tx)
        ) throw new Error(promptIdentityConflict);
        return {
          value: { queued: true, messageID: input.messageID },
          change: { sessionID, pulse: true },
        };
      });
    },
    "promptLedger.recover": function recoverPrompts(_input, tx) {
      ledger.recoverInterrupted(tx);
      return undefined;
    },
    "promptLedger.fact": function reconcilePrompt(input, tx) {
      return applyPromptFact(ledger, tx, input);
    },
    "promptLedger.stop": function stopLocalPrompts({ sessionID }, tx) {
      for (const row of ledger.live(sessionID)) {
        if (!ledgerLocal(row.state)) continue;
        applyPromptFact(ledger, tx, {
          expected: promptAdmission(row),
          fact: { type: "stopped", reason: stoppedBeforeStart },
        });
      }
      return { sessionID, pulse: true };
    },
  };
}
