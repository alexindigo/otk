// SPDX-License-Identifier: LGPL-3.0-only
import { isCancellation } from "@otk/protocol";
import type { PodmanRunner } from "./podman.ts";

/** A read could not establish identity; it did not prove a contradiction. */
export class VerificationUnavailable extends Error {}

export interface PodmanVerification {
  signal: AbortSignal;
  redact(text: string): string;
}

/** A failed read is unavailable evidence. The command stays with its owner. */
export async function verifyPodmanRead(
  operation: string,
  read: () => ReturnType<PodmanRunner>,
  { signal, redact }: PodmanVerification,
  allowNotFound = false,
): ReturnType<PodmanRunner> {
  function unavailable(detail: unknown, code?: number) {
    const cause = verificationCause(detail, redact);
    return new VerificationUnavailable(
      `Podman ${operation} failed${code === undefined ? "" : ` (${code})`}${
        cause ? `: ${cause.message}` : ""
      }`,
      { cause },
    );
  }
  signal.throwIfAborted();
  let result: Awaited<ReturnType<PodmanRunner>>;
  try {
    result = await read();
  } catch (error) {
    signal.throwIfAborted();
    if (isCancellation(error)) throw error;
    throw unavailable(error);
  }
  signal.throwIfAborted();
  if (result.code === 0 || allowNotFound && result.code === 1) return result;
  throw unavailable(result.stderr, result.code);
}

/** Retain bounded diagnostic text, never the command or transport's raw cause. */
export function verificationCause(
  error: unknown,
  redact: (text: string) => string,
): Error | undefined {
  const messages = new Set<string>();
  if (typeof error === "string") messages.add(error);
  for (let depth = 0; depth < 3 && error instanceof Error; depth++) {
    messages.add(error.message);
    error = error.cause;
  }
  const detail = redact([...messages].join(": "))
    .replace(/\b(?:Basic|Bearer)\s+[^\s,;]+/gi, "[redacted]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(/(https?:\/\/[^\s?"']+)\?[^\s"']+/gi, "$1?[redacted]")
    .replace(/\s+/g, " ").trim().slice(0, 512);
  return detail ? new Error(detail) : undefined;
}
