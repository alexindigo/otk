// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { ReaderReadInput } from "@otk/contract";
import type { ProviderReadCodec } from "@otk/harness";
import type { ReaderReadResult } from "./reader-generations.ts";

/** Internal transport for the existing A10 call. The adapter sees only its
 * declared contract member, never this scheduler request kind. */
declare module "@otk/harness" {
  interface ProviderReadKinds {
    "reader.foreground": {
      input: ReaderReadInput;
      result: ReaderReadResult;
      chunk: Uint8Array;
    };
  }
}

export const readerReadCodec: ProviderReadCodec<"reader.foreground"> = {
  replyCredit: true,
  *chunks(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    for (let offset = 0; offset < bytes.length; offset += 32_768) {
      yield bytes.slice(offset, offset + 32_768);
    }
  },
  create() {
    const decoder = new TextDecoder(), chunks: string[] = [];
    return {
      append(chunk) {
        chunks.push(decoder.decode(chunk, { stream: true }));
      },
      finish() {
        chunks.push(decoder.decode());
        return parseJson(chunks.join(""));
      },
    };
  },
};
