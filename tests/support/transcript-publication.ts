// SPDX-License-Identifier: LGPL-3.0-only
import { TranscriptPublication } from "../../core/transcript-publication.ts";
import { legacyReportBinding } from "../../core/reports/legacy-binding.ts";
import { IndexStore } from "../../core/index/store.ts";
import type {
  NativeProjectListResult,
  ReportPort,
  SessionFact,
  SessionID,
} from "@otk/contract";
import {
  type HarnessCore,
  type HarnessSink,
  readTranscriptPage,
  SessionIndex,
  type TranscriptIngress,
} from "@otk/harness";
import type { ContentClock, ContentOp, MessagePolicy } from "@otk/protocol";
import { cfg } from "./config.ts";

/** Test producers use the same projection-before-sequencing path as main. */
export function testPublication(
  policy: Pick<MessagePolicy, "replayops" | "replaybytes"> = cfg().messages,
  emit?: (id: string, op: ContentOp, clock?: ContentClock) => void,
): TranscriptPublication {
  const value = new TranscriptPublication(policy);
  if (emit) value.bind(emit);
  return value;
}

interface ReportingHarness {
  core: HarnessCore;
  readReportedSession(id: SessionID, signal: AbortSignal): Promise<SessionFact>;
  readProjects(signal: AbortSignal): Promise<NativeProjectListResult>;
  readPageFacts?: import("../../core/reports/page-read.ts").ReadNativePage;
  readReportedMessage?: NonNullable<
    Parameters<typeof legacyReportBinding>[0]["readRepair"]
  >;
  reportedAgentColor?: NonNullable<
    Parameters<typeof legacyReportBinding>[0]["agentColor"]
  >;
  liveOutcomes?: NonNullable<
    Parameters<typeof legacyReportBinding>[0]["readOutcomes"]
  >;
}

/** Direct legacy-adapter fixtures use the same real report bridge as main. */
export function withTestReports<
  Config extends { report: ReportPort },
  T extends ReportingHarness,
  Args extends unknown[],
>(
  create: new (
    config: Config,
    publication: TranscriptIngress,
    ...options: Args
  ) => T,
  config: Omit<NoInfer<Config>, "report"> & { messages?: MessagePolicy },
  publication: TranscriptIngress,
  ...options: Args
): T {
  const binding = legacyReportBinding({
    publication,
    now: Date.now,
    diagnostic: function diagnostic() {},
    readSession: function readSession(id, signal) {
      return adapter.readReportedSession(id, signal);
    },
    readProjects: function readProjects(signal) {
      return adapter.readProjects(signal);
    },
    readOutcomes: function readOutcomes(input, call) {
      return adapter.liveOutcomes?.(input, call) ??
        Promise.resolve({ items: [] });
    },
    readRepair: function readRepair(id, message, signal) {
      return adapter.readReportedMessage?.(id, message, signal) ??
        Promise.resolve(undefined);
    },
    recoveryPolicy: config.messages,
    agentColor: function agentColor(id, agent) {
      return adapter.reportedAgentColor?.(id, agent);
    },
  });
  const adapter = new create(
    {
      ...config,
      report: binding.report,
      digestReadback: binding.digestReadback,
    } as unknown as Config,
    publication,
    ...options,
  );
  binding.bind(adapter.core, adapter.readPageFacts?.bind(adapter));
  const start = adapter.core.start;
  adapter.core.start = function startWithTestIndex(sink: HarnessSink) {
    if (sink.index) return start.call(adapter.core, sink);
    // Direct fixtures may only record sink output. Report-owned projections
    // need the real index the production host supplies, including its updates.
    let packetDepth = 0;
    const queued = new Map<string, Parameters<HarnessSink["indexUpsert"]>[0]>();
    const index = new class extends IndexStore {
      override publicationPacket(apply: () => void): void {
        packetDepth++;
        try {
          super.publicationPacket(apply);
        } finally {
          if (--packetDepth === 0 && queued.size) {
            const flushed = [...queued.values()];
            queued.clear();
            for (const entry of flushed) sink.indexUpsert(entry);
          }
        }
      }
    }();
    index.observe(function record(entry) {
      if (packetDepth > 0) queued.set(entry.id, entry);
      else sink.indexUpsert(entry);
    });
    return start.call(adapter.core, {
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
  return adapter;
}

/** Give a directly driven fixture the host replay fence around its native page read. */
export function fixturePageReader(
  replay: Pick<TranscriptIngress["replay"], "clock" | "version">,
): <T>(
  id: string,
  signal: AbortSignal | undefined,
  read: () => Promise<T>,
) => Promise<T> {
  return function readPage<T>(
    id: string,
    signal: AbortSignal | undefined,
    read: () => Promise<T>,
  ): Promise<T> {
    return readTranscriptPage(replay, id, signal, read);
  };
}

/** A recording sink still needs the same index the product supplies. */
export function withTestIndex(sink: HarnessSink): HarnessSink {
  if (sink.index) return sink;
  const index = new IndexStore();
  index.observe(function record(entry) {
    sink.indexUpsert(entry);
  });
  return {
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
  };
}

/** Observe what the real index publishes after each accepted catalog write. */
export function observedCatalogIndex(
  publish?: (
    entry: NonNullable<ReturnType<SessionIndex["getMetadata"]>>,
  ) => void,
): SessionIndex {
  class ObservedIndex extends SessionIndex {
    override upsertCatalog(...args: Parameters<SessionIndex["upsertCatalog"]>) {
      super.upsertCatalog(...args);
      for (const { id } of args[0]) {
        const row = this.getMetadata(id);
        if (row) publish?.(row);
      }
    }
  }
  return new ObservedIndex();
}
