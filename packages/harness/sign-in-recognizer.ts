// SPDX-License-Identifier: LGPL-3.0-only
import type { SignInGuidedState, SignInPromptRecognizer } from "@otk/protocol";

export type { SignInGuidedState, SignInPromptRecognizer };

const OSC8_LINK_PATTERN =
  // deno-lint-ignore no-control-regex
  /\x1b\]8;[^;\x07\x1b]*;(https:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/g;
// deno-lint-ignore no-control-regex
const OSC_PATTERN = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// deno-lint-ignore no-control-regex
const CSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// deno-lint-ignore no-control-regex
const ESC_CHARSET_PATTERN = /\x1b[()#%*+\-/][0-9A-Za-z]/g;
// deno-lint-ignore no-control-regex
const ESC_OTHER_PATTERN = /\x1b[@-Z\\-_]/g;
// deno-lint-ignore no-control-regex
const CONTROL_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const URL_IN_LINE_PATTERN = /https:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g;
const URL_CONTINUATION_PATTERN = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
const WRAP_COLUMN_FLOOR = 76;

const CODE_PROMPT_PATTERN = /Paste code here(?:\s+if prompted)?\s*>/i;
const CODE_INVALID_PATTERN =
  /Invalid code\.\s*Please make sure the full code was copied\./i;
const CODE_INTERACTIVE_PATTERN =
  /Press Enter|Select login method|Choose the text style|Login failed:|Already logged in/i;

const GOOGLE_URL_PATTERN = /^https:\/\/accounts\.google\.com\//;
const GOOGLE_CALLBACK_PROMPT_PATTERN =
  /manually copy the URL you get redirected to|paste it below/i;
const GOOGLE_CODE_PROMPT_PATTERN = /Enter the authorization code\s*:/i;
const GOOGLE_INTERACTIVE_PATTERN =
  /Press Enter|Select login method:|OAuth callback error|OAuth setup failed/i;

const POST_SUBMIT_INVALID_PATTERN = /Invalid code\./i;
const POST_SUBMIT_INTERACTIVE_PATTERN =
  /Login failed:|OAuth callback error|OAuth setup failed|Select\s+\w|Press Enter/i;

const INVALID_CODE_MESSAGE =
  "Invalid code. Please make sure the full code was copied.";

const MAX_BUFFER_CHARS = 32 * 1024;
const DEFAULT_STARTING_TIMEOUT_MS = 5_000;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeTerminalOutput(
  raw: string,
): { text: string; links: string[] } {
  const links: string[] = [];
  const seen = new Set<string>();
  for (const match of raw.matchAll(OSC8_LINK_PATTERN)) {
    const url = match[1];
    if (url && !seen.has(url)) {
      seen.add(url);
      links.push(url);
    }
  }
  const text = raw
    .replace(OSC_PATTERN, "")
    .replace(CSI_PATTERN, "")
    .replace(ESC_CHARSET_PATTERN, "")
    .replace(ESC_OTHER_PATTERN, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(CONTROL_PATTERN, "");
  return { text, links };
}

export function extractUrls(
  text: string,
  links: readonly string[],
): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (url: string) => {
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  };
  for (const link of links) add(link);

  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const match of line.matchAll(URL_IN_LINE_PATTERN)) {
      let url = match[0];
      const end = (match.index ?? 0) + url.length;
      if (end === line.length && line.length >= WRAP_COLUMN_FLOOR) {
        let j = i + 1;
        while (j < lines.length) {
          const next = lines[j];
          if (
            !next || /^https?:\/\//i.test(next) ||
            !URL_CONTINUATION_PATTERN.test(next)
          ) {
            break;
          }
          url += next;
          i = j;
          j++;
          if (next.length < WRAP_COLUMN_FLOOR) break;
        }
      }
      add(url);
    }
  }
  return urls;
}

export function createCodePromptSignInRecognizer(
  hosts: readonly string[],
): SignInPromptRecognizer {
  const urlPattern = new RegExp(
    `^https://(?:${hosts.map(escapeRegex).join("|")})/`,
  );
  return (text, links) => {
    const url = extractUrls(text, links).find((candidate) =>
      urlPattern.test(candidate)
    );
    if (url && CODE_PROMPT_PATTERN.test(text)) {
      const hasInvalid = CODE_INVALID_PATTERN.test(text);
      return {
        kind: "ready",
        url,
        inputKind: "code",
        ...(hasInvalid ? { error: INVALID_CODE_MESSAGE } : {}),
      };
    }
    if (CODE_INTERACTIVE_PATTERN.test(text)) {
      return { kind: "interactive" };
    }
    return { kind: "starting" };
  };
}

export function recognizeGoogleOAuthSignIn(
  text: string,
  links: readonly string[],
): SignInGuidedState {
  const url = extractUrls(text, links).find((candidate) =>
    GOOGLE_URL_PATTERN.test(candidate)
  );
  if (url) {
    if (GOOGLE_CALLBACK_PROMPT_PATTERN.test(text)) {
      return { kind: "ready", url, inputKind: "callback-url" };
    }
    if (GOOGLE_CODE_PROMPT_PATTERN.test(text)) {
      return { kind: "ready", url, inputKind: "code" };
    }
  }
  if (GOOGLE_INTERACTIVE_PATTERN.test(text)) {
    return { kind: "interactive" };
  }
  return { kind: "starting" };
}

export interface GuidedPromptTrackerOptions {
  startingTimeoutMs?: number;
}

export interface GuidedPromptTracker {
  state(): SignInGuidedState;
  push(bytes: Uint8Array): void;
  markSubmitting(url: string, inputKind: "code" | "callback-url"): void;
  markInteractive(reason?: string): void;
  dispose(): void;
}

export function createGuidedPromptTracker(
  recognize: SignInPromptRecognizer,
  options?: GuidedPromptTrackerOptions,
): GuidedPromptTracker {
  const decoder = new TextDecoder("utf-8");
  const startingTimeoutMs = options?.startingTimeoutMs ??
    DEFAULT_STARTING_TIMEOUT_MS;
  let buffer = "";
  let current: SignInGuidedState = { kind: "starting" };
  let lastSubmitAtOffset: number | undefined;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  if (startingTimeoutMs > 0) {
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed && current.kind === "starting") {
        current = { kind: "interactive" };
      }
    }, startingTimeoutMs);
  }

  return {
    state: () => current,
    push(bytes: Uint8Array) {
      if (disposed || !bytes.length) return;
      const chunk = decoder.decode(bytes, { stream: true });
      if (!chunk) return;
      buffer += chunk;
      if (buffer.length > MAX_BUFFER_CHARS) {
        const dropped = buffer.length - MAX_BUFFER_CHARS;
        buffer = buffer.slice(dropped);
        if (lastSubmitAtOffset !== undefined) {
          lastSubmitAtOffset = Math.max(0, lastSubmitAtOffset - dropped);
        }
      }
      if (current.kind === "interactive") return;
      if (current.kind === "submitting") {
        const tail = normalizeTerminalOutput(
          buffer.slice(lastSubmitAtOffset ?? buffer.length),
        );
        if (POST_SUBMIT_INVALID_PATTERN.test(tail.text)) {
          current = {
            kind: "ready",
            url: current.url,
            inputKind: current.inputKind,
            error: INVALID_CODE_MESSAGE,
          };
          return;
        }
        if (POST_SUBMIT_INTERACTIVE_PATTERN.test(tail.text)) {
          current = { kind: "interactive" };
        }
        return;
      }
      const { text, links } = normalizeTerminalOutput(buffer);
      current = recognize(text, links);
      if (current.kind !== "starting") clearTimer();
    },
    markSubmitting(url: string, inputKind: "code" | "callback-url") {
      if (disposed) return;
      clearTimer();
      lastSubmitAtOffset = buffer.length;
      current = { kind: "submitting", url, inputKind };
    },
    markInteractive(reason?: string) {
      if (disposed) return;
      clearTimer();
      current = reason
        ? { kind: "interactive", reason }
        : { kind: "interactive" };
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}
