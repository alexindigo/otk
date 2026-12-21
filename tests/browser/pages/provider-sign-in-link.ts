// SPDX-License-Identifier: LGPL-3.0-only
import { expect, type Locator, type Page } from "@playwright/test";

export async function signInOutput(page: Page, url: string) {
  const checkpoint = Buffer.from(
    `Opening browser to sign in...\r\n\x1b[34m${url}\x1b[0m\r\n`,
  ).toString("base64");
  await page.routeWebSocket("**/api/terminal", (socket) => {
    socket.onMessage((message) => {
      const frame = JSON.parse(message.toString());
      if (frame.t !== "attach") return;
      socket.send(JSON.stringify({
        t: "snapshot",
        ch: frame.ch,
        cols: 60,
        rows: 10,
        checkpoint,
        title: "Sign-in terminal",
        foreground: null,
        status: "running",
      }));
    });
  });
}

async function signInLinkHit(dialog: Locator) {
  const terminal = dialog.getByRole("region", { name: "Sign-in terminal" });
  const output = terminal.getByRole("img");
  await expect(output).toHaveAccessibleName(/Opening browser to sign in/);
  const input = terminal.getByRole("textbox", { name: "Terminal input" });
  const position = await input.evaluate((node) => {
    const { left, top, height } = (node as HTMLTextAreaElement).style;
    // The input follows the cursor on the row below the checkpoint's URL.
    const rowHeight = parseFloat(height);
    return { x: parseFloat(left) + 2, y: parseFloat(top) - rowHeight / 2 };
  });
  return { output, position };
}

/** Right-click the painted link, using the known output row and live cell size. */
export async function openSignInLinkMenu(dialog: Locator) {
  const { output, position } = await signInLinkHit(dialog);
  await output.click({ button: "right", position });
}

/** Left-click the painted link, using the known output row and live cell size. */
export async function clickSignInLink(dialog: Locator) {
  const { output, position } = await signInLinkHit(dialog);
  await output.click({ button: "left", position });
}
