// SPDX-License-Identifier: LGPL-3.0-only
import type { Call } from "./call.ts";
import type { Log, Storage } from "./context.ts";
import type { MessageFact, SessionFact } from "./facts.ts";
import type { SessionID } from "./ids.ts";
import type { ReportAuthority } from "./report.ts";

/** Design section 4. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional inputs are optional.
export interface ReaderSetupInput {}

/** Design section 4: plain data only. @implementedBy adapter */
export interface ReaderSetupResult {
  setup: unknown;
}

/** Design section 4, draft 9 A10: without this, index through core reads.
 * @implementedBy adapter
 */
export interface BackgroundIndexCapability {
  setup(input: ReaderSetupInput, call: Call): Promise<ReaderSetupResult>;
  /** Absent: all foreground reads stay with their capability. */
  reads?: readonly string[];
}

/** Design section 4. @implementedBy otk */
export interface CreateReaderInput {
  setup: unknown;
  host: ReaderHost;
}

/** Design section 4: the named worker module exports a function of this type. */
export type CreateReader = (input: CreateReaderInput) => Reader;

/** Design section 4: bounded scan batch. @implementedBy adapter */
export interface ReaderReportInput {
  cursor?: string;
  sessions?: SessionFact[];
  messages?: { session: SessionID; items: MessageFact[] }[];
  complete?: { scope: unknown; ids: SessionID[]; authority: ReportAuthority };
}

/** Design section 4. @implementedBy adapter */
export interface ReaderSourceChangedInput {
  reason: string;
}

/** Design section 4, draft 9 A10: facilities local to one reader generation.
 * @implementedBy otk
 */
export interface ReaderHost {
  generation: number;
  storage: Storage;
  dataDir: string;
  report(input: ReaderReportInput): void;
  sourceChanged(input: ReaderSourceChangedInput): void;
  log: Log;
}

/** Design section 4. @implementedBy otk */
export interface ReaderScanInput {
  cursor?: string;
  budget: { items: number };
}

/** Design section 4. @implementedBy adapter */
export interface ReaderScanResult {
  cursor?: string;
  done: boolean;
}

/** Design section 4. @implementedBy otk */
export interface ReaderReadInput {
  member: string;
  input: unknown;
}

/** Design section 4. @implementedBy otk */
// deno-lint-ignore no-empty-interface -- additional inputs are optional.
export interface ReaderCloseInput {}

/** Design section 4, draft 9 A10: scan and optional foreground reads.
 * @implementedBy adapter
 */
export interface Reader {
  scan(input: ReaderScanInput, call: Call): Promise<ReaderScanResult>;
  /** Absent: run the matching capability on the main-process instance. */
  read?(input: ReaderReadInput, call: Call): Promise<unknown>;
  close(input: ReaderCloseInput, call: Call): Promise<void>;
}
