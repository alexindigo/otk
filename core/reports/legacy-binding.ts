// SPDX-License-Identifier: LGPL-3.0-only
import type { ReportPort, SessionID } from "@otk/contract";
import type {
  HarnessCore,
  SessionIndexView,
  TranscriptIngress,
} from "@otk/harness";
import {
  createReportBridge,
  type ReportBridge,
  type ReportBridgeOptions,
} from "./bridge.ts";
import { bindReportedReads } from "./reads.ts";
import {
  type PagePublication,
  type ReadNativePage,
  reportedPageRead,
} from "./page-read.ts";

/** The adapter keeps one port, but generations may each own a different sink. */
function boundStream<T extends { stream: string }>(
  input: T,
  epoch: number,
): T | undefined {
  const prefix = `${epoch}:`;
  if (input.stream.startsWith(prefix)) {
    return { ...input, stream: input.stream.slice(prefix.length) };
  }
}

type ChangeSubscription = (
  id: string,
  count: number,
  resumed?: Parameters<NonNullable<HarnessCore["subscriptions"]>>[2],
) => void;

/** One subscription demand per session: browser viewers plus a helper hold.
 * The adapter sees a change only when the combined count changes, and a
 * session is released only when neither a viewer nor a hold remains. */
export class SessionDemand {
  #viewers = new Map<string, number>();
  #holds = new Set<string>();
  #change?: ChangeSubscription;
  bind(change: ChangeSubscription): void {
    this.#change = change;
  }
  count(id: string): number {
    return (this.#viewers.get(id) ?? 0) + (this.#holds.has(id) ? 1 : 0);
  }
  view(
    id: string,
    count: number,
    resumed?: Parameters<ChangeSubscription>[2],
  ): void {
    if (count) this.#viewers.set(id, count);
    else this.#viewers.delete(id);
    this.#change?.(id, this.count(id), resumed);
  }
  hold(id: string, held: boolean): void {
    const before = this.count(id);
    if (held) this.#holds.add(id);
    else this.#holds.delete(id);
    const after = this.count(id);
    if (before !== after) this.#change?.(id, after);
  }
  clear(): void {
    this.#viewers.clear();
    this.#holds.clear();
  }
}

/** Holds a legacy instance's report port before its own scoped start sink exists. */
export function legacyReportBinding(
  options:
    & Omit<
      ReportBridgeOptions,
      "sink" | "startGeneration" | "publication" | "holdChild"
    >
    & {
      publication:
        & ReportBridgeOptions["publication"]
        & PagePublication
        & Pick<TranscriptIngress, "bind" | "ownerLost" | "stop">;
      /** The adapter streams only subscribed sessions, so a helper child whose
       * parent is viewed must be held as a subscription of its own. */
      holdChildren?: boolean;
    },
) {
  const { holdChildren, ...bridgeOptions } = options;
  let bridge: ReportBridge | undefined;
  const demand = new SessionDemand();
  let worker: SessionIndexView | undefined;
  let stopping: Promise<void> | undefined;
  let generation = 0;
  const report: ReportPort = {
    open(input) {
      const opened = bridge?.open(input);
      return { stream: opened ? `${generation}:${opened.stream}` : "unbound" };
    },
    close(input) {
      const active = boundStream(input, generation);
      if (active && !stopping) bridge?.close(active);
    },
    status(input) {
      bridge?.status(input);
    },
    sessions(input) {
      const active = boundStream(input, generation);
      if (active) bridge?.sessions(active);
    },
    transcript(input) {
      const active = boundStream(input, generation);
      if (active) bridge?.transcript(active);
    },
    requests(input) {
      const active = boundStream(input, generation);
      if (active) bridge?.requests(active);
    },
    projects(input) {
      const active = boundStream(input, generation);
      if (active) bridge?.projects(active);
    },
  };
  // Temporary worker and transcript reads. The reporting adapter never holds the
  // scoped index or sees its request, hierarchy or publication operations.
  const digestReadback = {
    hydrated(id: string) {
      const row = worker?.getMetadata(id);
      if (row && !row.deleted) return row;
    },
    helper(id: string) {
      return worker?.helper(id);
    },
    observeHelper(notify: (id: string) => void) {
      return worker?.observeDigest(notify);
    },
    turns(id: string) {
      return worker?.get(id)?.digest.turns;
    },
    activityRecovery(): readonly string[] {
      return (worker?.snapshotEntries() ?? []).flatMap(function demand(row) {
        return !row.deleted &&
            (row.status !== "idle" || row.attention.error ||
              row.attention.permissions || row.attention.questions)
          ? [row.id]
          : [];
      });
    },
  };
  function bind(core: HarnessCore, readPage?: ReadNativePage): void {
    const { start, stop, subscriptions } = core;
    let pageSink: Parameters<HarnessCore["start"]>[0] | undefined;
    if (readPage) {
      core.listMessages = reportedPageRead({
        publication: options.publication,
        bridge: function activeBridge() {
          return bridge;
        },
        read: readPage,
        summaries: function summaries(id) {
          return pageSink?.index?.snapshotEntry(id)?.digest.turns ?? {};
        },
      });
    }
    core.start = async function startReporting(sink) {
      if (bridge) return await start.call(core, sink);
      const epoch = ++generation;
      pageSink = sink;
      worker = sink.index;
      options.publication.bind(function deliver(id, op, clock) {
        if (epoch === generation) sink.content(id, op, clock);
      });
      const next = createReportBridge({
        ...bridgeOptions,
        ...(holdChildren && {
          holdChild: function holdChild(id: SessionID, held: boolean) {
            demand.hold(id, held);
            core.holdTranscript?.(id, held);
          },
        }),
        legacyPackets: true,
        sink,
        startGeneration: function startGeneration() {
          return generation;
        },
      });
      bridge = next;
      try {
        await start.call(core, sink);
        // Startup includes installing the project seeds it reported.
        await next.projectsSettled();
      } catch (error) {
        if (generation === epoch) {
          bridge = undefined;
          worker = undefined;
          generation++;
        }
        throw error;
      }
    };
    core.stop = function stopReporting() {
      if (stopping) return stopping;
      const owner = bridge;
      options.publication.ownerLost();
      stopping = stop.call(core).finally(async function stopped() {
        await owner?.stopTranscript();
        options.publication.stop();
        options.publication.resetClock();
        owner?.dispose();
        demand.clear();
        bridge = undefined;
        worker = undefined;
        generation++;
        stopping = undefined;
      });
      return stopping;
    };
    demand.bind(function changeSubscription(id, count, resumed) {
      if (!count) bridge?.releaseViewer(id as SessionID);
      subscriptions?.call(core, id, count, resumed);
    });
    core.subscriptions = function reportSubscriptions(id, count, resumed) {
      demand.view(id, count, resumed);
    };
    publishReads(core);
  }
  function publishReads(core: HarnessCore): void {
    bindReportedReads(core, function activeReport() {
      return bridge;
    });
  }
  return { report, bind, publishReads, digestReadback };
}
