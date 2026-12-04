// SPDX-License-Identifier: LGPL-3.0-only
import type { ProvidersCapability } from "@otk/protocol";

export function visualCtaProvider(expires: number): ProvidersCapability {
  return {
    list: () =>
      Promise.resolve([{
        id: "visual-provider",
        name: "Visual provider",
        methods: [{ kind: "key", label: "API key" }, {
          kind: "oauth",
          id: "visual-oauth",
          label: "Browser sign-in",
        }],
        connections: [{
          kind: "credential",
          id: "visual-account",
          label: "Review account",
          method: "key",
          needsAuth: false,
        }, {
          kind: "credential",
          id: "backup-account",
          label: "Backup account",
          method: "key",
          needsAuth: false,
        }],
      }]),
    start: () =>
      Promise.resolve({
        info: {
          kind: "oauth",
          mode: "code",
          expires,
          url: "https://example.invalid/approve",
          instructions: "Copy the review code here.",
        },
        signal: new AbortController().signal,
        status: () => Promise.resolve("pending"),
        complete: () => Promise.resolve(),
        cancel: () => Promise.resolve(),
      }),
    account: () => Promise.resolve(),
    observe: () => () => {},
  };
}
