// SPDX-License-Identifier: LGPL-3.0-only
import { TranscriptPublication } from "../../core/transcript-publication.ts";
import { IndexStore } from "../../core/index/store.ts";
import { legacyReportBinding } from "../../core/reports/legacy-binding.ts";
import type {
  NativeProjectListResult,
  ReportPort,
  SessionFact,
  SessionID,
  SessionsLiveCapability,
} from "@otk/contract";
import type { HarnessCore, HarnessSink, TranscriptIngress } from "@otk/harness";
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
  live?: SessionsLiveCapability;
  retainInventory?(ids: readonly SessionID[]): void;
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
    } as unknown as Config,
    publication,
    ...options,
  );
  binding.bind(
    adapter.core,
    adapter.readPageFacts?.bind(adapter),
    adapter.retainInventory?.bind(adapter),
    adapter.live,
  );
  const start = adapter.core.start;
  adapter.core.start = function startWithTestIndex(sink: HarnessSink) {
    if (sink.index) return start.call(adapter.core, sink);
    // Direct fixtures may only record sink output. Report-owned projections
    // need the real index the production host supplies, including its updates.
    const index = new IndexStore();
    const projectedPage = adapter.readPageFacts !== undefined;
    if (projectedPage) {
      index.observe(function record(entry) {
        sink.indexUpsert(entry);
      });
    }
    return start.call(adapter.core, {
      ...sink,
      index,
      indexUpsert(entry) {
        index.upsertMetadata(entry);
        if (!projectedPage) sink.indexUpsert(entry);
      },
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
