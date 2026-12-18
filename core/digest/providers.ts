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
import {
  DigestNativeDb,
  type OpencodeV1Config,
  opencodeV1DigestMigrations,
  type OpencodeV1DigestReadiness,
  OpencodeV1DigestSink,
  type OpencodeV1DigestStorage,
  opencodeV1IsolatedReads,
  opencodeV1ReadCodecs,
} from "@otk/harness-opencode-v1";
import {
  indexBackground as v2BackgroundIndex,
  opencodeV2DigestMigrations,
  OpencodeV2DigestSink,
  type V2NativeConfig,
} from "@otk/harness-opencode-v2-server";
import { upgradeRead } from "../features/opencode-v2-upgrade.ts";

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
  [upgradeRead]: arrayReadCodec(),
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
type ProviderDigestSink = OpencodeV1DigestSink;
export type WorkerDigestSink =
  & DigestSink
  & Partial<Pick<ProviderDigestSink, "coverTranscript">>
  & Pick<
    NativeReader,
    | "readerInventory"
    | "readerInitialScan"
    | "readerDeliveryScan"
    | "observeDelivery"
    | "getMessage"
    | "readContract"
  >
  & Pick<
    ProviderDigestSink,
    | "readers"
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
      isolatedReads?: ReadonlySet<keyof ProviderReadKinds>;
      create: (
        policy: DigestPolicy,
        storage: OpencodeV1DigestStorage,
        readiness: OpencodeV1DigestReadiness,
        observe?: ConstructorParameters<typeof DigestNativeDb>[1],
      ) => { sink: WorkerDigestSink; legacyReaders: ProviderReaders };
    }
  >([["opencode-v1", {
    migrations: opencodeV1DigestMigrations,
    reads: opencodeV1ReadCodecs as ProviderReadCodecs,
    isolatedReads: opencodeV1IsolatedReads,
    create: (policy, storage, readiness, observe) => {
      const sink = new OpencodeV1DigestSink(
        native as OpencodeV1Config,
        policy,
        storage,
        fetch,
        (file) => new DigestNativeDb(file, observe),
        readiness,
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
          [upgradeRead]: ({ ids }, signal) => sink.upgradeProof(ids, signal),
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
