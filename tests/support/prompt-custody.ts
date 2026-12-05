// SPDX-License-Identifier: LGPL-3.0-only

/** D85/D116/D117: check a single known prompt against both render and storage. */
export function assertPromptCustody(input: {
  composer: boolean;
  bubbles: number;
  browser: boolean;
  serverReceipt: boolean;
  recalling?: boolean;
}): void {
  if (Number(input.composer) + input.bubbles !== 1) {
    throw new Error("The prompt must render in exactly one place");
  }
  if (input.browser && input.serverReceipt && !input.recalling) {
    throw new Error("The browser retained a mirror after the server receipt");
  }
}
