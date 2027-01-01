// SPDX-License-Identifier: LGPL-3.0-only
import {
  HarnessError,
  type ImageAttachmentInput,
  ReadAdmission,
} from "@otk/harness";
import {
  ATTACHMENT_IMAGE,
  type Capabilities,
  type InlineImageReason,
  isImagePartID,
  OperationFailure,
} from "@otk/protocol";
import { decodeBase64 } from "@std/encoding/base64";
import { allowedOrigin } from "../auth/middleware.ts";
import type { ServiceConfig } from "../config/schema.ts";
import { sessionID } from "../ws/params.ts";
import {
  attachmentImageBytes,
  type ImageLimits,
  type LocalFiles,
  validateLocalPath,
} from "./local-files.ts";

const ERROR_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const IMAGE_STATUS: Record<InlineImageReason, number> = {
  outside: 403,
  denied: 403,
  missing: 404,
  "not-image": 415,
  "too-large": 413,
  "too-many-pixels": 413,
};

function rejection(status: number, code: string) {
  if (status === 404) {
    return new Response("Not found", { status, headers: ERROR_HEADERS });
  }
  return Response.json({ code }, { status, headers: ERROR_HEADERS });
}

export class InlineImages {
  readonly #reads: ReadAdmission;

  constructor(
    private readonly options: {
      files: Pick<LocalFiles, "imageFacts" | "imageBytes">;
      limits: ImageLimits;
      concurrency: number;
      reads?: ReadAdmission;
      directory(sessionID: string, signal: AbortSignal): Promise<string>;
      attachment?: NonNullable<Capabilities["images"]>["attachment"];
    },
  ) {
    // All image GETs use the same lane/priority: the existing admission queue
    // is FIFO in that case, and removes requests when their signal aborts.
    this.#reads = options.reads ??
      new ReadAdmission(undefined, options.concurrency);
  }

  async facts(
    directory: Promise<string> | string,
    paths: readonly string[],
    signal?: AbortSignal,
    sessionID?: string,
  ) {
    return await this.options.files.imageFacts(
      await directory,
      paths,
      this.options.limits,
      signal,
      sessionID,
    );
  }

  async response(
    request: Request,
    cfg: Pick<ServiceConfig, "server">,
    signal = request.signal,
  ): Promise<Response> {
    if (request.method !== "GET") return rejection(405, "method");
    if (
      (request.headers.has("origin") ||
        request.headers.get("sec-fetch-site") === "cross-site") &&
      !allowedOrigin(request, cfg)
    ) {
      return rejection(403, "origin");
    }
    const query = new URL(request.url).searchParams;
    let id: string;
    const path = query.get("path"),
      messageID = query.get(ATTACHMENT_IMAGE.message),
      partID = query.get(ATTACHMENT_IMAGE.part);
    let attachment: ImageAttachmentInput | undefined;
    try {
      if (
        query.getAll("session").length !== 1
      ) return rejection(400, "params");
      id = sessionID({ session: query.get("session") }, "session")!;
      if (query.size === 2 && path !== null) validateLocalPath(path);
      else if (
        query.size === 3 && path === null && messageID &&
        messageID.length <= 256 && partID && isImagePartID(partID)
      ) {
        attachment = {
          sessionID: id,
          messageID,
          partID,
          maxBytes: this.options.limits.maxbytes,
        };
      } else return rejection(400, "params");
    } catch {
      return rejection(400, "params");
    }
    let directory: string | undefined;
    try {
      if (path !== null) directory = await this.options.directory(id, signal);
    } catch (error) {
      signal.throwIfAborted();
      return error instanceof HarnessError && error.code === "session"
        ? rejection(404, "session")
        : rejection(503, "image-unavailable");
    }
    const release = await this.#reads.acquire(
      signal,
      true,
      undefined,
      "interactive",
    );
    try {
      const part = attachment
        ? await this.options.attachment?.(attachment, signal)
        : undefined;
      const image = attachment
        ? part &&
          await attachmentImageBytes(
            decodeBase64(part.dataBase64),
            part.name,
            this.options.limits,
          )
        : await this.options.files.imageBytes(
          directory!,
          path!,
          this.options.limits,
          signal,
          id,
        );
      if (!image) return rejection(404, "image-missing");
      if (!("bytes" in image)) {
        return rejection(
          IMAGE_STATUS[image.fact.reason],
          "image-" + image.fact.reason,
        );
      }
      const { bytes, etag, fact } = image;
      const filename = encodeURIComponent(fact.name).replace(
        /[!'()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
      );
      const headers = {
        ...ERROR_HEADERS,
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "Cache-Control": "private, no-cache",
        "Content-Type": fact.mime,
        "Content-Disposition": "inline; filename*=UTF-8''" + filename,
        ETag: etag,
      };
      if (request.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(bytes, {
        headers: { ...headers, "Content-Length": String(bytes.byteLength) },
      });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HarnessError && error.code === "session") {
        return rejection(404, "session");
      }
      if (
        error instanceof OperationFailure && error.code === "image-too-large"
      ) return rejection(413, "image-too-large");
      return rejection(503, "image-unavailable");
    } finally {
      release();
    }
  }
}
