// SPDX-License-Identifier: LGPL-3.0-only
import type { SignInGuidedState, SignInPromptRecognizer } from "@otk/protocol";

export type { SignInGuidedState, SignInPromptRecognizer };

const OSC8_LINK_PATTERN =
  // deno-lint-ignore no-control-regex
  /\x1b\]8;[^;\x07\x1b]*;(https:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/gi;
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

const URL_IN_LINE_PATTERN = /https:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;
const URL_CONTINUATION_PATTERN = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
const URL_QUERY_PATTERN = /[?&%]/;
const URL_FRAGMENT_PATTERN = /[&=%_-]/;
const ONE_WORD_SENTENCE_PATTERN = /^[A-Za-z]+[.!]+$/;
const WRAP_COLUMN_FLOOR = 40;
const SIGN_IN_URL_CUE_PATTERN =
  /\b(?:visit|sign in at|authorize the application|open this url):$/i;

const CODE_PROMPT_PATTERN = /Paste code here(?:\s+if prompted)?\s*>/gi;
const CODE_INVALID_PATTERN =
  /Invalid code\.\s*Please make sure the full code was copied\./i;
const CODE_INTERACTIVE_PATTERN =
  /Press Enter|Select login method|Choose the text style|Login failed:|Already logged in/i;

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

export function isHttpsUrl(candidate: string): boolean {
  try {
    return new URL(candidate).protocol === "https:";
  } catch {
    return false;
  }
}

function isUrlContinuation(line: string, url: string): boolean {
  return URL_CONTINUATION_PATTERN.test(line) && !/^https?:\/\//i.test(line) &&
    (line.length >= WRAP_COLUMN_FLOOR || URL_FRAGMENT_PATTERN.test(line) ||
      URL_QUERY_PATTERN.test(url) && !ONE_WORD_SENTENCE_PATTERN.test(line));
}

function* plainUrlCandidates(
  text: string,
): Generator<{ url: string; afterCue: boolean }> {
  const lines = text.split("\n");
  let previousLine = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const match of line.matchAll(URL_IN_LINE_PATTERN)) {
      let url = match[0];
      const prefix = line.slice(0, match.index).trimEnd();
      const end = match.index + url.length;
      if (
        end === line.length &&
        (line.length >= WRAP_COLUMN_FLOOR || URL_QUERY_PATTERN.test(url))
      ) {
        const minWidth = Math.min(line.length, WRAP_COLUMN_FLOOR);
        while (i + 1 < lines.length && isUrlContinuation(lines[i + 1], url)) {
          const next = lines[++i];
          url += next;
          if (next.length < minWidth) break;
        }
      }
      yield {
        url,
        afterCue: SIGN_IN_URL_CUE_PATTERN.test(prefix || previousLine),
      };
    }
    previousLine = lines[i].trimEnd() || previousLine;
  }
}

export function extractUrls(text: string, links: readonly string[]): string[] {
  const urls = new Set(links.filter(Boolean));
  for (const { url } of plainUrlCandidates(text)) urls.add(url);
  return [...urls];
}

function signInUrl(
  outputBeforePrompt: string,
  links: readonly string[],
): string | undefined {
  // OSC-8 provides the exact destination, even when its displayed label wraps.
  const link = links.find(isHttpsUrl);
  if (link) return link;
  let cued: string | undefined;
  let latest: string | undefined;
  for (const { url, afterCue } of plainUrlCandidates(outputBeforePrompt)) {
    if (!isHttpsUrl(url)) continue;
    latest = url;
    if (afterCue) cued = url;
  }
  return cued ?? latest;
}

export function recognizeCodePromptSignIn(
  text: string,
  links: readonly string[],
): SignInGuidedState {
  const prompt = [...text.matchAll(CODE_PROMPT_PATTERN)].at(-1);
  const url = prompt && signInUrl(text.slice(0, prompt.index), links);
  if (url) {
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
}

export function recognizeGoogleOAuthSignIn(
  text: string,
  links: readonly string[],
): SignInGuidedState {
  const callback = text.search(GOOGLE_CALLBACK_PROMPT_PATTERN);
  const prompt = callback >= 0
    ? callback
    : text.search(GOOGLE_CODE_PROMPT_PATTERN);
  const url = prompt >= 0 ? signInUrl(text.slice(0, prompt), links) : undefined;
  if (url) {
    return {
      kind: "ready",
      url,
      inputKind: callback >= 0 ? "callback-url" : "code",
    };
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
