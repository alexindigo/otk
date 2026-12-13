// SPDX-License-Identifier: LGPL-3.0-only
import type { ReportPort } from "@otk/contract";
import type { HarnessCore } from "@otk/harness";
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

/** Holds a legacy instance's report port before its own scoped start sink exists. */
export function legacyReportBinding(
  options: Omit<ReportBridgeOptions, "sink" | "startGeneration"> & {
    publication: PagePublication;
  },
) {
  let bridge: ReportBridge | undefined;
  let generation = 0;
  const report: ReportPort = {
    open(input) {
      const opened = bridge?.open(input);
      return { stream: opened ? `${generation}:${opened.stream}` : "unbound" };
    },
    close(input) {
      const active = boundStream(input, generation);
      if (active) bridge?.close(active);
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
      const next = createReportBridge({
        ...options,
        sink,
        startGeneration: function startGeneration() {
          return generation;
        },
      });
      bridge = next;
      try {
        await start.call(core, sink);
      } catch (error) {
        if (generation === epoch) {
          bridge = undefined;
          generation++;
        }
        throw error;
      }
    };
    core.stop = async function stopReporting() {
      const epoch = generation;
      const owner = bridge;
      try {
        await stop.call(core);
      } finally {
        if (epoch === generation) {
          await owner?.stopTranscript();
          bridge = undefined;
          generation++;
        }
      }
    };
    core.subscriptions = function reportDemand(id, count) {
      if (!count) {
        bridge?.releaseViewer(id as import("@otk/contract").SessionID);
      }
      subscriptions?.call(core, id, count);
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
