// SPDX-License-Identifier: LGPL-3.0-only
export { nativeMessageFact } from "./transcript-reports.ts";
export { OpencodeV2ServerAdapter } from "./adapter.ts";
export { deliveryCoversTerminal } from "./metadata.ts";
export { isOpencodeV2Version } from "./native-compatibility.ts";
export { registration } from "./registration.ts";
export { settingsIdentity } from "./settings-identity.ts";
export {
  discoverV2,
  probeVersion,
  serviceFile,
  serviceHeaders,
  serviceRegistrationPath,
} from "./discovery.ts";
export type {
  DiscoveredService,
  ProbeTarget,
  VersionProbe,
} from "./discovery.ts";
export { V2Client } from "./client.ts";
export { readPlaceActivity } from "./place-activity.ts";
/** The prompt port, for composition with a scripted native API. */
export { V2Prompt } from "./prompt.ts";
export { V2NativeDb } from "./native-db.ts";
export { V2ProjectTopology } from "./project-topology.ts";
export type { OpenCodeClient } from "./client.ts";
export { opencodeV2SessionID } from "./ids.ts";
export { decodeEvent, V2_SILENCE_MS, V2Stream } from "./stream.ts";
export type { StreamPorts, V2Event } from "./stream.ts";
export { CatalogExecutor, V2Catalogs } from "./catalogs.ts";
export {
  catalogReaders,
  mapAgents,
  mapCommands,
  mapConfig,
  mapModels,
  mapSkills,
  mergeCommands,
} from "./catalog-readers.ts";
export { HistoryReader } from "./history.ts";
export * from "./messages.ts";
export * from "./map.ts";
export * from "./transcript.ts";
export * from "./transcript-reads.ts";
export * from "./digest.ts";
export * from "./digest-migrations.ts";
export * from "./prefetch.ts";
export type { ClaudeExternalRuntime } from "./claude-external.ts";
