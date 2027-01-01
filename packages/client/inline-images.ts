// SPDX-License-Identifier: LGPL-3.0-only
import {
  ATTACHMENT_IMAGE,
  type ImageRootGrantScope,
  INLINE_IMAGE_ROUTE,
  type InlineImageFact,
  type Part,
  type PathSemantics,
  rasterType,
  type TaskImageRef,
} from "@otk/protocol";
import { safeWebUrl } from "./external-links.ts";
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
  retain(): () => void;
  start(): void;
  loaded(attempt: ImageReadAttempt): void;
  failed(attempt: ImageReadAttempt): void;
};

export const DEFAULT_IMAGE_CACHE_MAX_BYTES = 64 * 1024 * 1024;

export function estimateImageSourceBytes(src: string | undefined): number {
  return src ? src.length * 2 : 0;
}

type ImageReadCell = ImageRead & {
  leases: number;
  bytes: number;
  readonly src: string;
  offerStored(src: string): void;
};

function evictUnleasedImageCells(
  cells: Map<string, ImageReadCell>,
  cache: { bytes: number },
  maxBytes: number,
  touched?: string,
  onEvict?: (src: string) => void,
): void {
  for (const [key, cell] of cells) {
    if (cache.bytes <= maxBytes) break;
    if (key === touched || cell.leases > 0) continue;
    cells.delete(key);
    cache.bytes -= cell.bytes;
    cell.bytes = 0;
    onEvict?.(cell.src);
  }
}

function restoreLeasedImageCell(
  cells: Map<string, ImageReadCell>,
  key: string,
  read: ImageReadCell,
  updateBytes: () => void,
): void {
  if (read.leases !== 1 || cells.has(key)) return;
  cells.set(key, read);
  updateBytes();
}

/** Track browser image results without fetching the URL through a different policy. */
export function createImageReads(
  acquire: (source: ImageReadSource) => Promise<string | null>,
  factory: StateFactory = createState,
  options: { maxBytes?: number; onEvict?: (src: string) => void } = {},
): (source: ImageReadSource) => ImageRead {
  const cells = new Map<string, ImageReadCell>();
  const cache = { bytes: 0 };
  const maxBytes = options.maxBytes ?? DEFAULT_IMAGE_CACHE_MAX_BYTES;
  function evict(touched?: string) {
    evictUnleasedImageCells(
      cells,
      cache,
      maxBytes,
      touched,
      options.onEvict,
    );
  }
  return (source: ImageReadSource): ImageRead => {
    const key = source.key ??
      JSON.stringify([source.src, !!source.credentialed]);
    const found = cells.get(key);
    if (found) {
      cells.delete(key);
      cells.set(key, found);
      if (source.stored) found.offerStored(source.stored);
      return found;
    }
    let attempt: ImageReadAttempt = { ...source, revision: 0 };
    let current: ImageRead["state"] = { tag: "loading" };
    let started = false;
    let stored = source.stored;
    let usedStored = false;
    let usedEquivalent = false;
    const binding = factory({ revision: 0 });
    function isCurrent() {
      return cells.get(key) === read;
    }
    function isActive() {
      return isCurrent() || read.leases > 0;
    }
    function updateBytes() {
      if (!isCurrent()) return;
      // These strings can alias each other, but stored fallback and acquired
      // bytes can also differ and remain retained together by the cell.
      let bytes = 0;
      for (const src of new Set([source.src, stored, attempt.src])) {
        bytes += estimateImageSourceBytes(src);
      }
      cache.bytes += bytes - read.bytes;
      read.bytes = bytes;
      evict(key);
    }
    function publish(next: ImageRead["state"]) {
      if (!isActive()) return;
      current = next;
      updateBytes();
      binding.update((s) => s.revision++);
    }
    function presentStored(src: string) {
      usedStored = true;
      attempt = { src, revision: attempt.revision + 1 };
      publish({ tag: "loading", value: attempt });
    }
    function acquireEquivalent() {
      if (!isActive()) return;
      usedEquivalent = true;
      attempt = { ...source, revision: attempt.revision + 1 };
      const captured = attempt;
      publish({ tag: "loading" });
      void acquire(source).then((src) => {
        if (!isActive() || captured !== attempt) return;
        if (src === null) return fail(captured, !stored);
        attempt = { src, revision: captured.revision };
        publish({ tag: "ready", value: attempt });
      }, () => fail(captured));
    }
    function fail(value: ImageReadAttempt, missing = false) {
      if (!isActive() || attempt !== value || current.tag === "failed") return;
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
    const read: ImageReadCell = {
      leases: 0,
      bytes: 0,
      get src() {
        return current.value?.src ?? stored ?? attempt.src;
      },
      get state() {
        void binding.state.revision;
        return current;
      },
      retain() {
        read.leases++;
        restoreLeasedImageCell(cells, key, read, updateBytes);
        let released = false;
        return function release() {
          if (released) return;
          released = true;
          if (--read.leases === 0) evict();
        };
      },
      offerStored(src) {
        if (stored) return;
        stored = src;
        if (started && current.tag !== "ready") presentStored(src);
        else updateBytes();
      },
      start() {
        if (!isActive() || started || current.tag !== "loading") return;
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
        if (!isActive() || attempt !== value || current.tag === "failed") {
          return;
        }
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
    updateBytes();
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
  if (/^data:image\//i.test(src) && !/\p{Cc}/u.test(src)) {
    return { kind: "data", href: src };
  }
  const mention = hrefPath(src, style);
  if (mention) {
    return {
      kind: "local",
      mention: {
        raw: mention.raw,
        path: mention.path,
        ...(mention.search ? { search: mention.search } : {}),
        ...(mention.hash ? { hash: mention.hash } : {}),
      },
    };
  }
  const href = safeWebUrl(src);
  if (href) return { kind: "web", href };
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

export function imageFolderDisplayPath(path: string): string | undefined {
  let clean = path.trim();
  if (!clean) return undefined;
  if (/^file:/i.test(clean)) {
    const mention = hrefPath(clean);
    if (!mention) return undefined;
    clean = mention.path;
  }
  while (clean.length > 1 && clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  if (clean === "/") return undefined;
  if (clean === "~") return "~";
  const lastSlash = clean.lastIndexOf("/");
  if (clean.startsWith("~/")) {
    return lastSlash <= 1 ? "~" : clean.slice(0, lastSlash);
  }
  if (clean.startsWith("/")) {
    return lastSlash <= 0 ? undefined : clean.slice(0, lastSlash);
  }
  return lastSlash < 0 ? "." : clean.slice(0, lastSlash) || ".";
}

export interface ImageFolderGrantChoice {
  readonly scope: ImageRootGrantScope;
  readonly label: string;
  readonly tooltip: string;
  readonly programAvailable: boolean;
}

export function imageFolderGrantChoices(options: {
  folder: string;
  projectName?: string;
  programName?: string;
}): readonly ImageFolderGrantChoice[] {
  const { folder, projectName, programName } = options;
  return [
    {
      scope: "session",
      label: "This session",
      tooltip: `Allow images from ${folder} in this session.`,
      programAvailable: true,
    },
    {
      scope: "project",
      label: "This project",
      tooltip: projectName
        ? `Allow images from ${folder} across ${projectName}.`
        : `Allow images from ${folder} across this project.`,
      programAvailable: true,
    },
    {
      scope: "program",
      label: "This program",
      tooltip: programName
        ? `Allow images from ${folder} across program ${programName}.`
        : "This project is not in a program.",
      programAvailable: programName !== undefined,
    },
    {
      scope: "all",
      label: "All sessions",
      tooltip: `Allow images from ${folder} across all projects and sessions.`,
      programAvailable: true,
    },
  ];
}
