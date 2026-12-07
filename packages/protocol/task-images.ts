// SPDX-License-Identifier: LGPL-3.0-only
export type ImageSource = "attached" | "tool";

export interface TaskImageRef {
  messageID: string;
  partID: string;
}

export const fileImagePartID = (ordinal: number): string => `file:${ordinal}`;
export const toolImagePartID = (toolID: string, ordinal: number): string =>
  `tool:${toolID}:${ordinal}`;

export interface TaskImageItem extends TaskImageRef {
  source: ImageSource;
  name: string;
  mime: string;
  size?: number;
  path?: string;
  tool?: string;
  agent?: string;
  text?: string;
  created: number;
}

// The suffix disambiguates multiple images from one native message.
export type TaskImageCursor = [seq: number, messageID: string, partID: string];
export interface TaskImagePageInput {
  id: string;
  before?: TaskImageCursor;
  source: ImageSource;
  filter?: string;
  limit: number;
}

export interface TaskImagePage {
  id: string;
  count: number;
  complete: boolean;
  items: TaskImageItem[];
  next?: TaskImageCursor;
  unsupported?: true;
}

export const ATTACHMENT_IMAGE = {
  session: "session",
  message: "message",
  part: "part",
} as const;

export function isImagePartID(value: string): boolean {
  return /^(?:file:(?:0|[1-9]\d*)|tool:[\w.:-]{1,180}:(?:0|[1-9]\d*))$/.test(
    value,
  );
}

export interface ImagesCapabilities {
  images: {
    list(
      input: TaskImagePageInput,
      signal?: AbortSignal,
    ): Promise<TaskImagePage>;
    attachment(
      input: TaskImageRef & { sessionID: string; maxBytes: number },
      signal?: AbortSignal,
    ): Promise<
      Extract<import("./rpc.ts").PromptPart, { source: "upload" }> | null
    >;
  };
}
