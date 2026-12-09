// SPDX-License-Identifier: LGPL-3.0-only
import type {
  PrefetchInput,
  PrefetchPage,
  TranscriptFacts,
  TranscriptInput,
} from "./transcript-reads.ts";
declare module "@otk/harness" {
  interface ProviderReadKinds {
    "opcv2.helper.progress": {
      input: { sessionID: string };
      result: import("@otk/protocol").HelperSummary;
      chunk: string;
    };
    "opcv2.transcript": {
      // Older direct callers supplied a coverage hint; a facts read ignores it.
      input: TranscriptInput & { demandCoverage?: true };
      result: TranscriptFacts;
      chunk: string;
    };
    "opcv2.transcript.head": {
      input: { sessionID: string; cutoff?: string; messageID?: string };
      result: import("./transcript-reads.ts").NativeHead | null;
      chunk: string;
    };
    "opcv2.request.anchor": {
      input: { sessionID: string; messageID?: string };
      result: { seq?: number };
      chunk: string;
    };
    "opcv2.message.prefetch": {
      input: PrefetchInput;
      result: PrefetchPage;
      chunk: string;
    };
  }
}
