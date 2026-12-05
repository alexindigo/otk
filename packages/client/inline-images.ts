// SPDX-License-Identifier: LGPL-3.0-only
import {
  ATTACHMENT_IMAGE,
  INLINE_IMAGE_ROUTE,
  type InlineImageFact,
  type PathSemantics,
  rasterType,
  type TaskImageRef,
} from "@otk/protocol";
import { hrefPath, type PathMention } from "./file-paths.ts";
import { formatBytes, metaList } from "./format.ts";
import type { ReadState } from "./collection-state.ts";
import { createState, type StateFactory } from "./state.ts";

export type ImageReadSource = {
  src: string;
  credentialed?: boolean;
  key?: string;
};
export type ImageReadAttempt = ImageReadSource & { revision: number };
export type ImageRead = {
  state: ReadState<ImageReadAttempt>;
  start(): void;
  loaded(attempt: ImageReadAttempt): void;
  failed(attempt: ImageReadAttempt): void;
};

/** Track browser image results without fetching the URL through a different policy. */
export function createImageReads(
  acquire: (source: ImageReadSource) => Promise<string>,
  factory: StateFactory = createState,
): (source: ImageReadSource) => ImageRead {
  const cells = new Map<string, ImageRead>();
  return (source: ImageReadSource): ImageRead => {
    const key = source.key ??
      JSON.stringify([source.src, !!source.credentialed]);
    const found = cells.get(key);
    if (found) {
      cells.delete(key);
      cells.set(key, found);
      return found;
    }
    let attempt: ImageReadAttempt = { ...source, revision: 0 };
    let current: ImageRead["state"] = { tag: "loading" };
    let started = false;
    const binding = factory({ revision: 0 });
    const publish = (next: ImageRead["state"]) => {
      current = next;
      binding.update((s) => s.revision++);
    };
    const read: ImageRead = {
      get state() {
        void binding.state.revision;
        return current;
      },
      start() {
        if (started || current.tag !== "loading") return;
        started = true;
        if (!source.key) {
          publish({ tag: "loading", value: attempt });
          return;
        }
        const captured = attempt;
        void acquire(source).then((src) => {
          if (captured !== attempt) return;
          attempt = { src, revision: captured.revision };
          publish({ tag: "ready", value: attempt });
        }, () => read.failed(captured));
      },
      loaded(value) {
        if (attempt === value && current.tag === "loading") {
          publish({ tag: "ready", value });
        }
      },
      failed(value) {
        if (attempt !== value || current.tag === "failed") return;
        publish({
          tag: "failed",
          cause: {
            kind: "info",
            text: "Image unavailable",
            action: {
              label: "Retry",
              run: () => {
                if (current.tag !== "failed" || attempt !== value) return;
                attempt = { ...source, revision: attempt.revision + 1 };
                started = false;
                publish({ tag: "loading" });
                read.start();
              },
            },
          },
        });
      },
    };
    cells.set(key, read);
    return read;
  };
}

export function pictureSource(
  api: URL,
  sessionID: string,
  ref: TaskImageRef,
): ImageReadSource {
  return {
    key: JSON.stringify([api.href, sessionID, ref.messageID, ref.partID]),
    src: attachmentImageUrl(api, sessionID, ref.messageID, ref.partID),
    credentialed: true,
  };
}

export type ImageSource =
  | { kind: "local"; mention: PathMention }
  | { kind: "web" | "data"; href: string };
export type ClientImageFailure = {
  status: "unavailable";
  reason: "load-failed" | "unsupported";
};
type Unavailable =
  | Extract<InlineImageFact, { status: "unavailable" }>
  | ClientImageFailure;

export function imageSource(
  src: string,
  style?: PathSemantics["style"],
): ImageSource | undefined {
  if (/^data:image\//i.test(src)) return { kind: "data", href: src };
  const mention = hrefPath(src, style);
  if (mention) {
    return { kind: "local", mention: { raw: mention.raw, path: mention.path } };
  }
  try {
    const url = new URL(src);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return { kind: "web", href: src };
    }
  } catch {
    // No implicit browser-relative URL for an unrecognized source.
  }
}

export function inlineImageUrl(
  api: URL,
  sessionID: string,
  path: string,
): string {
  const url = new URL(INLINE_IMAGE_ROUTE, api);
  url.searchParams.set("session", sessionID);
  url.searchParams.set("path", path);
  return url.href;
}

export function attachmentImageUrl(
  api: URL,
  sessionID: string,
  messageID: string,
  partID: string,
): string {
  const url = new URL(INLINE_IMAGE_ROUTE, api);
  url.searchParams.set(ATTACHMENT_IMAGE.session, sessionID);
  url.searchParams.set(ATTACHMENT_IMAGE.message, messageID);
  url.searchParams.set(ATTACHMENT_IMAGE.part, partID);
  return url.href;
}

/** Byte transport for reusing a preview as a draft upload. */
export async function readInlineImage(
  url: string,
  name: string,
  credentialed: boolean,
): Promise<File> {
  const response = await fetch(url, {
    credentials: credentialed ? "include" : "omit",
  });
  if (!response.ok) throw new Error(`Couldn't read ${name}`);
  const blob = await response.blob();
  const type = await reuseImageType(blob, credentialed);
  if (!type) throw new Error(`Not an image: ${name}`);
  return new File([blob], name, { type });
}

async function reuseImageType(
  blob: Blob,
  credentialed: boolean,
): Promise<string | undefined> {
  if (blob.type.startsWith("image/")) return blob.type;
  if (credentialed || blob.type !== "application/octet-stream") return;
  return rasterType(new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
}

export function imageReason(fact: Unavailable): string {
  switch (fact.reason) {
    case "outside":
      return "Outside allowed folders";
    case "denied":
      return "Not allowed";
    case "missing":
      return "Not found";
    case "not-image":
      return "Not an image";
    case "too-large":
      return `Too large to show (${formatBytes(fact.size!)}, limit ${
        formatBytes(fact.limit!)
      })`;
    case "too-many-pixels":
      return `Too many pixels (${fact.width} x ${fact.height})`;
    case "load-failed":
      return "Couldn't load";
    case "unsupported":
      return "This server can't show local images";
  }
}

export function imageFactsLine<
  T extends { mime: string; width?: number; height?: number; size?: number },
>(
  fact: T,
): string {
  const kind = {
    "image/png": "PNG",
    "image/jpeg": "JPEG",
    "image/gif": "GIF",
    "image/webp": "WebP",
    "image/svg+xml": "SVG",
  }[fact.mime];
  return metaList([
    kind ? `${kind} image` : fact.mime,
    fact.width && fact.height ? `${fact.width} x ${fact.height}` : undefined,
    fact.size === undefined ? undefined : formatBytes(fact.size),
  ]);
}
