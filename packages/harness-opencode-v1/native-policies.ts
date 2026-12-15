// SPDX-License-Identifier: LGPL-3.0-only
/** The host supplies these limits through registration settings. */
export interface MessagePolicy {
  bridgepages: number;
  prefetchms: number;
  prefetchbytes: number;
  coolms: number;
  preloadms: number;
  concurrency: number;
  replayops: number;
  replaybytes: number;
  recoveryconcurrency: number;
  recoverypending: number;
  retryms: number;
}

export interface AttachmentPolicy {
  concurrency: number;
  maxrefs: number;
  maxbytes: number;
}

export interface DigestPolicy {
  idlems: number;
  parallel: number;
  background: boolean;
  batch: number;
  slicems: number;
  cpu: number;
  memoryreserve: number;
  maxpending: number;
  publishrows: number;
  retryms: number;
  busyms: number;
}

/** Retain amortized SQL reads when a configured batch must yield mid-scan. */
export function digestRowFloor(policy: Pick<DigestPolicy, "batch">): number {
  return Math.max(1, Math.ceil(policy.batch / 8));
}
