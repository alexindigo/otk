// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  Context,
  EnvironmentView,
  InstanceID,
  MessageFact,
  PartFact,
  Registration,
  ReportPort,
  SessionID,
} from "@otk/contract";
import { assertRejects } from "@std/assert";
import { emptyContent, reduce } from "@otk/client";
import {
  type DigestPort,
  type ExternalToolRegistration,
  ExternalToolSignIns,
  requireCapability,
  SessionIndex,
  type TranscriptIngress,
} from "@otk/harness";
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
import { hostedAdmission } from "../../core/reports/admission.ts";
import {
  type ContractHostOptions,
  hostContractAdapter,
} from "../../core/reports/host.ts";
import { testPublication, withTestIndex } from "./transcript-publication.ts";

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
  const start = host.core.start.bind(host.core);
  host.core.start = (sink) => start(withTestIndex(sink));
  return Object.assign(host, { contract });
}

type HostedRegistration<Native extends Adapter> =
  & Omit<Registration, "create">
  & {
    create(context: Context): Native;
  };

/** Run a fixture through the same registration and host as production. */
export function hostedFixture<
  Settings extends {
    messages: NonNullable<ContractHostOptions["bridgeDeps"]["recoveryPolicy"]>;
  },
  Tail extends unknown[],
  Native extends Adapter,
>(
  registration: (
    settings: Settings & { toolSignIns?: ExternalToolSignIns },
    ...dependencies: Tail
  ) => HostedRegistration<Native>,
  settings: NoInfer<Settings>,
  options: {
    environment?: ContractHostOptions["environment"];
    nativeDbPath?: string;
    externalTools?: readonly ExternalToolRegistration[];
    digest?: DigestPort & ContractHostOptions["digest"];
    ownDigest?: boolean;
    admission?: Context["admission"];
    adapterStorage?(): Context["storage"] & object;
    diagnostic?: (value: unknown) => void;
  },
  publication: TranscriptIngress,
  ...dependencies: NoInfer<Tail>
) {
  const nativeDbPath = options.nativeDbPath;
  const defaultEnvironment: EnvironmentView = {
    id: "test",
    epoch: 1,
    facets: nativeDbPath
      ? {
        files: {
          async local({ path }, call) {
            call.signal.throwIfAborted();
            if (path !== nativeDbPath || !(await Deno.lstat(path)).isFile) {
              throw new Error("Fixture native database is not a local file");
            }
            call.signal.throwIfAborted();
            return { path };
          },
          shared: () => Promise.resolve({}),
        },
      }
      : {},
  };
  const environment = options.environment ?? defaultEnvironment;
  const digest = options.digest;
  let port: ReportPort | undefined;
  const tools = options.externalTools && new ExternalToolSignIns(
    options.externalTools,
    () =>
      typeof environment === "function"
        ? environment()?.epoch
        : environment.epoch,
    () => port?.status({ changed: ["providers"] }),
  );
  const declared = registration(
    { ...settings, toolSignIns: tools },
    ...dependencies,
  );
  let native: Native | undefined;
  const host = hostContractAdapter({
    registration: declared,
    environment,
    settings: {},
    publication,
    externalTools: tools,
    digest,
    startDigest: options.ownDigest ? digest?.start.bind(digest) : undefined,
    adapterStorage: options.adapterStorage,
    adapter(report, ports) {
      port = report;
      return native = declared.create({
        instanceID: "test" as InstanceID,
        report,
        get storage() {
          return ports.storage;
        },
        get catalogSnapshots() {
          return ports.catalogSnapshots;
        },
        admission: options.admission ??
          (digest?.admission
            ? hostedAdmission(digest.admission.bind(digest))
            : undefined),
        log() {},
      });
    },
    bridgeDeps: {
      recoveryPolicy: settings.messages,
      now: Date.now,
      diagnostic: options.diagnostic ?? (() => {}),
    },
  });
  const start = host.core.start.bind(host.core);
  host.core.start = (sink) => start(withTestIndex(sink));
  if (options.ownDigest && digest) {
    const stop = host.core.stop.bind(host.core);
    host.core.stop = async function stopFixture() {
      try {
        await stop();
      } finally {
        await digest.stop();
      }
    };
  }
  if (!native) throw new Error("Contract host did not construct the adapter");
  return Object.assign(host, { native: native as Native });
}
