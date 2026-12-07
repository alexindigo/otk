// SPDX-License-Identifier: LGPL-3.0-only
import {
  ATTACHMENT_IMAGE,
  INLINE_IMAGE_ROUTE,
  type InlineImageFact,
  type Part,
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
  attachment?: true;
  stored?: string;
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
  acquire: (source: ImageReadSource) => Promise<string | null>,
  factory: StateFactory = createState,
): (source: ImageReadSource) => ImageRead {
  const cells = new Map<
    string,
    ImageRead & { offerStored(src: string): void }
  >();
  return (source: ImageReadSource): ImageRead => {
    const key = source.key ??
      JSON.stringify([source.src, !!source.credentialed]);
    const found = cells.get(key);
    if (found) {
      if (source.stored) found.offerStored(source.stored);
      cells.delete(key);
      cells.set(key, found);
      return found;
    }
    let attempt: ImageReadAttempt = { ...source, revision: 0 };
    let current: ImageRead["state"] = { tag: "loading" };
    let started = false;
    let stored = source.stored;
    let usedStored = false;
    let usedEquivalent = false;
    const binding = factory({ revision: 0 });
    const publish = (next: ImageRead["state"]) => {
      current = next;
      binding.update((s) => s.revision++);
    };
    function presentStored(src: string) {
      usedStored = true;
      attempt = { src, revision: attempt.revision + 1 };
      publish({ tag: "loading", value: attempt });
    }
    function acquireEquivalent() {
      usedEquivalent = true;
      attempt = { ...source, revision: attempt.revision + 1 };
      const captured = attempt;
      publish({ tag: "loading" });
      void acquire(source).then((src) => {
        if (captured !== attempt) return;
        if (src === null) return fail(captured, !stored);
        attempt = { src, revision: captured.revision };
        publish({ tag: "ready", value: attempt });
      }, () => fail(captured));
    }
    function fail(value: ImageReadAttempt, missing = false) {
      if (attempt !== value || current.tag === "failed") return;
      publish({
        tag: "failed",
        cause: source.attachment
          ? {
            kind: "info",
            text: missing ? "Image unavailable" : "Couldn't load attachment",
          }
          : {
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
    }
    const read: ImageRead & { offerStored(src: string): void } = {
      get state() {
        void binding.state.revision;
        return current;
      },
      offerStored(src) {
        if (stored) return;
        stored = src;
        if (started && current.tag !== "ready") presentStored(src);
      },
      start() {
        if (started || current.tag !== "loading") return;
        started = true;
        if (stored) presentStored(stored);
        else if (source.key) acquireEquivalent();
        else {
          publish({ tag: "loading", value: attempt });
        }
      },
      loaded(value) {
        if (attempt === value && current.tag === "loading") {
          publish({ tag: "ready", value });
        }
      },
      failed(value) {
        if (attempt !== value || current.tag === "failed") return;
        if (stored && value.src !== stored && !usedStored) {
          presentStored(stored);
        } else if (
          stored && value.src === stored && source.key && !usedEquivalent
        ) {
          acquireEquivalent();
        } else fail(value);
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
  stored?: string,
): ImageReadSource {
  return {
    key: JSON.stringify([api.href, sessionID, ref.messageID, ref.partID]),
    src: attachmentImageUrl(api, sessionID, ref.messageID, ref.partID),
    credentialed: true,
    ...(ref.partID.startsWith("file:") && { attachment: true, stored }),
  };
}

/** Only bytes embedded in the part, or a read of its exact message identity. */
export function messageImageSource(
  part: Pick<Extract<Part, { kind: "file" }>, "mime" | "url" | "picture">,
  endpoint?: { api: URL; sessionID: string },
): ImageReadSource | undefined {
  if (!part.mime.startsWith("image/")) return;
  const data = part.url &&
    /^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/]+={0,2})$/i
      .exec(part.url)?.[1];
  const stored = data && data.length % 4 === 0 ? part.url : undefined;
  return part.picture && endpoint
    ? pictureSource(endpoint.api, endpoint.sessionID, part.picture, stored)
    : stored
    ? { src: stored, attachment: true }
    : undefined;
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
