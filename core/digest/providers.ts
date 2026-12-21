// SPDX-License-Identifier: LGPL-3.0-only
/** Application composition for native providers. Scheduler/bridge know no codec. */
import {
  arrayReadCodec,
  catalogFileCodec,
  catalogModelCodec,
  type DigestPolicy,
  type DigestSink,
  historyAttachmentCodec,
  identityReadCodec,
  imageAttachmentCodec,
  imageListCodec,
  type ProviderReadCodecs,
  type ProviderReaders,
  type ProviderReadKinds,
  sessionListReadCodec,
} from "@otk/harness";
import {
  createProviderReader,
  type NativeReader,
  providerReaderMembers,
} from "./provider-reader.ts";
import { hostEnvironmentFiles } from "../files/environment.ts";
import {
  DigestNativeDb,
  type OpencodeV1Config,
  opencodeV1DigestMigrations,
  type OpencodeV1DigestReadiness,
  OpencodeV1DigestSink,
  type OpencodeV1DigestStorage,
  opencodeV1IsolatedModelRead,
} from "@otk/harness-opencode-v1";
import { v1ReadCodecs } from "./v1-read-codecs.ts";
import {
  indexBackground as v2BackgroundIndex,
  opencodeV2DigestMigrations,
  OpencodeV2DigestSink,
  type V2NativeConfig,
} from "@otk/harness-opencode-v2-server";

const v2Provider = "opencode-v2-server";

/** Legacy transport; none of these codecs belong to the V2 native reader. */
export const v2ReadCodecs: ProviderReadCodecs = {
  "catalog.project": arrayReadCodec(),
  "catalog.repository": arrayReadCodec(),
  "catalog.agents": arrayReadCodec(),
  "catalog.commands": arrayReadCodec(),
  "catalog.skills": arrayReadCodec(),
  "catalog.models": catalogModelCodec,
  "catalog.resources": arrayReadCodec(),
  "catalog.resourceTemplates": arrayReadCodec(),
  "catalog.config": arrayReadCodec(),
  "catalog.files": catalogFileCodec,
  "history.list": arrayReadCodec(),
  "history.entries": arrayReadCodec(),
  "history.attachments": historyAttachmentCodec,
  "images.list": imageListCodec,
  "images.attachment": imageAttachmentCodec,
  "identity.batch": identityReadCodec,
  "sessions.list": sessionListReadCodec,
};

/** Keep the serving host and scripted native fixtures on one contribution. */
export function v2DigestBinding(native: V2NativeConfig) {
  return {
    provider: v2Provider,
    managedReader: true,
    reads: v2ReadCodecs,
    background: v2BackgroundIndex(native),
    keepNewerMetadata: true,
  } as const;
}

/** Open selected contribution map; future providers add their config here. */
export interface DigestProviderConfigs {
  "opencode-v1": OpencodeV1Config;
  "opencode-v2-server": V2NativeConfig;
}
export type DigestNativeConfig =
  DigestProviderConfigs[keyof DigestProviderConfigs];
export type WorkerDigestSink =
  & Omit<DigestSink, "detail">
  & {
    coverTranscript?(
      id: string,
      boundary: import("@otk/harness").DigestBoundary,
      signal: AbortSignal,
    ): Promise<void>;
  }
  & Pick<
    NativeReader,
    | "readerInventory"
    | "readerInitialScan"
    | "readerDeliveryScan"
    | "observeDelivery"
    | "getMessage"
    | "readContract"
    | "detail"
    | "readers"
  >
  & Pick<
    OpencodeV1DigestSink,
    | "connection"
    | "projects"
    | "hydrate"
    | "discover"
    | "pending"
    | "invalidate"
    | "invalidateHelper"
    | "requestHelper"
    | "discoveryProject"
    | "deleted"
    | "deleteIntent"
    | "transcriptMetadata"
  >;
export function selectDigestProvider(
  key: string,
  native: DigestNativeConfig,
) {
  const contributions = new Map<
    string,
    {
      migrations: typeof opencodeV1DigestMigrations;
      reads: ProviderReadCodecs;
      readerMembers?: readonly string[];
      helperOnMessages?: boolean;
      isolatedReads?: ReadonlySet<keyof ProviderReadKinds>;
      create: (
        policy: DigestPolicy,
        storage: OpencodeV1DigestStorage,
        readiness:
          & OpencodeV1DigestReadiness
          & ConstructorParameters<typeof OpencodeV2DigestSink>[3],
        observe?: ConstructorParameters<typeof DigestNativeDb>[1],
      ) => { sink: WorkerDigestSink; legacyReaders: ProviderReaders };
    }
  >([["opencode-v1", {
    migrations: opencodeV1DigestMigrations,
    reads: v1ReadCodecs,
    isolatedReads: new Set([opencodeV1IsolatedModelRead]),
    helperOnMessages: true,
    create: (policy, storage, readiness, observe) => {
      const sink = new OpencodeV1DigestSink(
        native as OpencodeV1Config,
        policy,
        storage,
        fetch,
        (file) => new DigestNativeDb(file, observe),
        readiness,
        hostEnvironmentFiles(),
      );
      return { sink, legacyReaders: sink.readers };
    },
  }], [v2Provider, {
    migrations: opencodeV2DigestMigrations,
    reads: v2ReadCodecs,
    readerMembers: v2BackgroundIndex(native as V2NativeConfig).reads,
    create: (policy, storage, readiness, observe) => {
      const sink = new OpencodeV2DigestSink(
        native as V2NativeConfig,
        policy,
        storage,
        readiness,
        observe,
      );
      return {
        sink,
        legacyReaders: {
          ...sink.readers,
        },
      };
    },
  }]]);
  const selected = contributions.get(key);
  if (!selected) throw new Error("Unknown digest provider");
  // This key identifies the codec in legacy rows; the worker's database path
  // (not the key) selects its native inventory and derived state.
  return {
    ...selected,
    key,
    readerMembers: selected.readerMembers ?? providerReaderMembers,
    createReader: createProviderReader,
  };
}
