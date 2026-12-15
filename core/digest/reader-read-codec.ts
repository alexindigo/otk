// SPDX-License-Identifier: LGPL-3.0-only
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
      chunk: string;
    };
  }
}

export const readerReadCodec: ProviderReadCodec<"reader.foreground"> = {
  *chunks(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    for (let offset = 0; offset < bytes.length; offset += 32_768) {
      yield btoa(
        String.fromCharCode(...bytes.subarray(offset, offset + 32_768)),
      );
    }
  },
  create() {
    const decoder = new TextDecoder(), chunks: string[] = [];
    return {
      append(chunk) {
        const bytes = Uint8Array.from(
          atob(chunk),
          (char) => char.charCodeAt(0),
        );
        chunks.push(decoder.decode(bytes, { stream: true }));
      },
      finish() {
        chunks.push(decoder.decode());
        return JSON.parse(chunks.join(""));
      },
    };
  },
};
