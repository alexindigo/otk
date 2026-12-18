// SPDX-License-Identifier: LGPL-3.0-only
import type { ImagesAttachmentInput } from "@otk/contract";
import { V2OperationFailure as OperationFailure } from "./native-failures.ts";
import type { HistoryAttachment } from "./history.ts";
import { imageName } from "./digest-images.ts";
import { uploadSize } from "./native-upload.ts";

export type ImageAttachmentInput = Pick<ImagesAttachmentInput, "maxBytes"> & {
  messageID: string;
  partID: string;
  sessionID: string;
};

export const fileImagePartID = (ordinal: number): string => `file:${ordinal}`;
export const toolImagePartID = (toolID: string, ordinal: number): string =>
  `tool:${toolID}:${ordinal}`;

function isImagePartID(value: string): boolean {
  return /^(?:file:(?:0|[1-9]\d*)|tool:[\w.:-]{1,180}:(?:0|[1-9]\d*))$/.test(
    value,
  );
}

export function imageAttachmentKey(
  partID: string,
): { ordinal: number; tool?: string } | undefined {
  if (!isImagePartID(partID)) return;
  const split = partID.lastIndexOf(":"),
    ordinal = Number(partID.slice(split + 1));
  if (!Number.isSafeInteger(ordinal)) return;
  return {
    ordinal,
    tool: partID.startsWith("tool:") ? partID.slice(5, split) : undefined,
  };
}

export const imageMime = (mime: unknown): mime is string =>
  typeof mime === "string" && mime.startsWith("image/");

export function imageTooLarge(): never {
  throw new OperationFailure("rejected", "image-too-large", undefined, {
    reason: "The image exceeds the attachment byte limit.",
  });
}

export const imageEncodedLimit = (maxBytes: number): number =>
  Math.ceil(maxBytes / 3) * 4 + 256;

export function inlineImageAttachment(
  input: ImageAttachmentInput,
  item: { name?: unknown; mime?: unknown; uri?: unknown; data?: unknown },
): HistoryAttachment[] {
  if (!imageMime(item.mime)) return [];
  const uri = typeof item.uri === "string" ? item.uri : "";
  const encoded = typeof item.data === "string" ? item.data : undefined;
  const limit = imageEncodedLimit(input.maxBytes);
  if (uri.length > limit || (encoded?.length ?? 0) > limit) imageTooLarge();
  const url = /^data:(image\/[^;,]+);base64,(.*)$/i.exec(uri);
  const dataBase64 = encoded ?? (url?.[1] === item.mime ? url[2] : undefined);
  if (
    !dataBase64 || dataBase64.length % 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)
  ) return [];
  if (uploadSize(dataBase64) > input.maxBytes) imageTooLarge();
  const { messageID, partID } = input;
  return [{
    ref: { messageID, partID },
    part: {
      kind: "file",
      source: "upload",
      name: imageName(item.name, "Image"),
      mime: item.mime,
      dataBase64,
    },
  }];
}

/** Cap decoded bytes before the native JSON/binary body collector runs. */
export function boundImageResponse(
  response: Response,
  limit: number,
): Response {
  if (!response.body) return response;
  let bytes = 0;
  const bounded = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, output) {
        if ((bytes += chunk.length) > limit) imageTooLarge();
        output.enqueue(chunk);
      },
    }),
  );
  return new Response(bounded, {
    status: response.status,
    headers: response.headers,
  });
}
