// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ReaderReadInput,
  ReaderReportInput,
  ReaderScanInput,
  ReaderScanResult,
} from "@otk/contract";
import type { ReaderReadResult } from "./reader-generations.ts";

export type ReaderRequest =
  | {
    t: "start";
    generation: number;
    name: string;
    setup: unknown;
    dataDir: string;
  }
  | { t: "scan"; id: number; input: ReaderScanInput }
  | { t: "read"; id: number; input: ReaderReadInput }
  | { t: "cancel"; id: number }
  | { t: "close" };

export type ReaderReply =
  | { t: "ready" }
  | { t: "report"; input: ReaderReportInput }
  | { t: "source-changed" }
  | { t: "scan"; id: number; value: ReaderScanResult }
  | { t: "read"; id: number; value: ReaderReadResult }
  | { t: "failed"; id?: number }
  | { t: "closed" };
