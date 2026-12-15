// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  Context,
  InstanceID,
  MessageFact,
  PartFact,
  Registration,
  SessionID,
} from "@otk/contract";
import { assertRejects } from "@std/assert";
import { emptyContent, reduce } from "@otk/client";
import { requireCapability, SessionIndex } from "@otk/harness";
import {
  isSessionID,
  type MessagePolicy,
  OperationFailure,
  type PromptPart,
  usageTool,
} from "@otk/protocol";
import {
  messageFactToMessage,
  partFactToPart,
} from "../../core/reports/bridge.ts";
import { hostEnvironmentFiles } from "../../core/files/environment.ts";
import { IndexStore } from "../../core/index/store.ts";
import {
  type ContractHostOptions,
  hostContractAdapter,
} from "../../core/reports/host.ts";
import { testPublication } from "./transcript-publication.ts";

export type HostedSink = Parameters<
  ReturnType<typeof hostedRegistration>["core"]["start"]
>[0];
export type HostedContentOp = Parameters<HostedSink["content"]>[1];
export type HostedSessionMetadata = Parameters<HostedSink["indexUpsert"]>[0];
export type HostedHarness = ReturnType<typeof hostedRegistration>;
export type HostedMessagePage = Awaited<
  ReturnType<HostedHarness["core"]["listMessages"]>
>;
export type HostedMessage = HostedMessagePage["items"][number];
export type HostedPromptPart = PromptPart;

export const requireHostedCapability: typeof requireCapability =
  requireCapability;
export const hostedSessionID: typeof isSessionID = isSessionID;

/** Explicit sink fixtures can keep their in-memory index owner. */
export function hostedIndex(): SessionIndex {
  return new SessionIndex();
}

export function assertHostedFailure(send: () => Promise<unknown>) {
  return assertRejects(send, OperationFailure);
}

export function hostedMessage(
  message: MessageFact & { sessionID: string },
  sessionID = message.sessionID,
): HostedMessage {
  return messageFactToMessage(sessionID as SessionID, message);
}

export function hostedToolUsage(part: PartFact) {
  return usageTool(partFactToPart(part));
}

export function renderHostedContent(events: Iterable<HostedContentOp>) {
  let state = emptyContent();
  for (const event of events) state = reduce(state, event);
  return state;
}

export const testAdmission: NonNullable<Context["admission"]> = {
  acquire(_input, { signal }) {
    signal.throwIfAborted();
    return Promise.resolve({ release() {} });
  },
};

/** Exercise an adapter through the production contract host in a native fixture. */
export function hostedRegistration(
  declared: Omit<Registration, "create"> & {
    create(context: Context): Adapter;
  },
  messages: MessagePolicy,
  publication = testPublication(messages),
  storage?: Context["storage"],
  digest?: ContractHostOptions["digest"],
  admission?: Context["admission"],
) {
  let contract!: Adapter;
  const host = hostContractAdapter({
    registration: declared,
    environment: {
      id: "test",
      epoch: 1,
      facets: { files: hostEnvironmentFiles() },
    },
    settings: {},
    publication,
    digest,
    ...(storage && {
      adapterStorage: function adapterStorage() {
        return storage;
      },
    }),
    adapter(report, ports) {
      return contract = declared.create({
        instanceID: "test" as InstanceID,
        report,
        get storage() {
          return ports.storage;
        },
        get catalogSnapshots() {
          return ports.catalogSnapshots;
        },
        admission,
        log() {},
      });
    },
    bridgeDeps: {
      recoveryPolicy: messages,
      now: Date.now,
      diagnostic() {},
    },
  });
  const start = host.core.start;
  host.core.start = function startWithTestIndex(sink) {
    if (sink.index) return start(sink);
    const index = new IndexStore();
    index.observe(function record(entry) {
      sink.indexUpsert(entry);
    });
    return start({
      ...sink,
      index,
      indexUpsert: index.upsertMetadata.bind(index),
      indexRemove(id) {
        index.remove(id);
        sink.indexRemove(id);
      },
      indexReset(rows) {
        index.resetMetadata(rows);
        sink.indexReset(rows);
      },
    });
  };
  return Object.assign(host, { contract });
}
