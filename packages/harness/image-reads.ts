// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CapabilityContracts,
  TaskImagePage,
  TaskImagePageInput,
  TaskImageRef,
} from "@otk/protocol";
import {
  historyAttachmentCodec,
  type HistoryReadKinds,
} from "./history-reads.ts";
import type { ProviderReadCodec, ProviderReadPort } from "./provider-reads.ts";

export type ImageAttachmentInput = TaskImageRef & {
  sessionID: string;
  maxBytes: number;
};
export interface ImageReadKinds {
  "images.list": {
    input: TaskImagePageInput;
    result: TaskImagePage;
    chunk: TaskImagePage;
  };
  "images.attachment":
    & Omit<HistoryReadKinds["history.attachments"], "input">
    & { input: ImageAttachmentInput };
}

export const imageListCodec: ProviderReadCodec<"images.list"> = {
  *chunks(page) {
    yield page;
  },
  create() {
    let page: TaskImagePage | undefined;
    return {
      append(value) {
        page = value;
      },
      finish() {
        if (!page) throw new Error("Missing image page");
        return page;
      },
    };
  },
};
export const imageAttachmentCodec: ProviderReadCodec<"images.attachment"> = {
  chunks: (value, rows) => historyAttachmentCodec.chunks(value, rows),
  create: () => historyAttachmentCodec.create(),
};

export function imageReads(
  port: ProviderReadPort,
): CapabilityContracts["images"] {
  return {
    list: (input, signal) =>
      port.read("images.list", input, {
        owner: crypto.randomUUID(),
        priority: "user",
        signal,
      }),
    attachment: async (input, signal) =>
      (await port.read("images.attachment", input, {
        owner: crypto.randomUUID(),
        priority: "user",
        signal,
      }))[0]?.part ?? null,
  };
}
