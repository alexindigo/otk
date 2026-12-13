// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ReportPort,
  SessionID,
  SessionsLiveCapability,
} from "@otk/contract";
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
import { bindReportedReads, inventoryReferences } from "./reads.ts";
import { enrichPageTurns, pageHelperSummaries } from "./message-page.ts";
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

/** Holds a legacy instance's report port before its own scoped start sink exists. */
export function legacyReportBinding(
  options:
    & Omit<ReportBridgeOptions, "sink" | "startGeneration" | "publication">
    & {
      publication:
        & ReportBridgeOptions["publication"]
        & PagePublication
        & Pick<TranscriptIngress, "bind" | "ownerLost" | "stop">;
    },
) {
  let bridge: ReportBridge | undefined;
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
    requestsAtLocation(input) {
      const active = boundStream(input, generation);
      if (active) bridge?.requestsAtLocation?.(active);
    },
    projects(input) {
      const active = boundStream(input, generation);
      if (active) bridge?.projects(active);
    },
  };
  function bind(
    core: HarnessCore,
    readPage?: ReadNativePage,
    retainInventory?: (ids: readonly SessionID[]) => void,
    live?: SessionsLiveCapability,
  ): void {
    const { start, stop, subscriptions } = core;
    if (readPage) {
      core.listMessages = reportedPageRead({
        publication: options.publication,
        bridge: function activeBridge() {
          return bridge;
        },
        read: readPage,
        summaries: function summaries(id) {
          return worker?.snapshotEntry(id)?.digest.turns ?? {};
        },
      });
    } else {
      const list = core.listMessages;
      core.listMessages = async function readLegacyPage(id, input, signal) {
        const publish = input.publish;
        const bound = function enrich(
          page: Parameters<typeof enrichPageTurns>[0],
        ) {
          if (bridge) bridge.attachHelpers(page);
          else {pageHelperSummaries(page, function noObservation() {
              return undefined;
            });}
          return enrichPageTurns(page, worker?.get(id)?.digest.turns ?? {});
        };
        return bound(
          await list.call(
            core,
            id,
            publish
              ? {
                ...input,
                publish: function project(page) {
                  publish(bound(page));
                },
              }
              : input,
            signal,
          ),
        );
      };
      const snapshot = core.snapshotMessages?.bind(core);
      if (snapshot) {
        core.snapshotMessages = async function readLegacySnapshot(
          id,
          input,
          signal,
        ) {
          const page = await snapshot(id, input, signal);
          return input.scope?.bodyOnly
            ? page
            : enrichPageTurns(page, worker?.get(id)?.digest.turns ?? {});
        };
      }
    }
    core.start = async function startReporting(sink) {
      if (bridge) return await start.call(core, sink);
      const epoch = ++generation;
      worker = sink.index;
      retainInventory?.(inventoryReferences(sink.index));
      if (!readPage) {
        options.publication.bind(function deliver(id, op, clock) {
          if (epoch === generation) sink.content(id, op, clock);
        });
      }
      const next = createReportBridge({
        ...options,
        legacyPackets: !readPage,
        sink,
        startGeneration: function startGeneration() {
          return generation;
        },
      });
      bridge = next;
      try {
        if (live?.hold) {
          const scalar = new Set(sink.retainedTerminalSessions);
          const ids = (sink.retainedSessions ?? []).filter(function body(id) {
            return !scalar.has(id);
          }) as SessionID[];
          await live.hold({ ids }, { signal: new AbortController().signal });
        }
        await start.call(core, sink);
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
      if (!readPage) options.publication.ownerLost();
      stopping = stop.call(core).finally(async function stopped() {
        await bridge?.stopTranscript();
        if (!readPage) {
          options.publication.stop();
          options.publication.resetClock();
        }
        bridge?.dispose();
        bridge = undefined;
        worker = undefined;
        generation++;
        stopping = undefined;
      });
      return stopping;
    };
    core.subscriptions = function reportDemand(id, count, resumed) {
      if (!count) bridge?.releaseViewer(id as SessionID);
      subscriptions?.call(core, id, count, resumed);
      if (count) bridge?.acquireViewer(id as SessionID);
    };
    publishReads(core);
  }
  function publishReads(core: HarnessCore): void {
    bindReportedReads(core, function activeReport() {
      return bridge;
    });
  }
  return { report, bind, publishReads };
}
