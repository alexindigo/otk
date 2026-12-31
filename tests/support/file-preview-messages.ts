// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, join } from "@std/path";
import type { Message } from "@otk/protocol";
import { markdown } from "@otk/content";
import {
  filePreviewAssets,
  filePreviewFiles,
  filePreviewLink,
} from "../fixtures/file-previews.ts";

/** Real local files and a closed transcript, with no native prompt dependency. */
export async function filePreviewMessages(root: string): Promise<Message[]> {
  const directory = join(root, "projects", "otk");
  for (
    const [path, bytes] of Object.entries({
      ...filePreviewFiles,
      ...filePreviewAssets,
    })
  ) {
    const destination = join(directory, path);
    await Deno.mkdir(dirname(destination), { recursive: true });
    await Deno.writeTextFile(destination, bytes);
  }
  return [{
    id: "file-preview-message",
    sessionID: "tstv1-otk",
    role: "user",
    time: { created: 1 },
    parts: [{
      id: "file-preview-text",
      kind: "text",
      synthetic: false,
      blocks: markdown(
        Object.keys(filePreviewFiles).map((path) => `\`${path}\``).join(" ") +
          "\n\n`notes/page.html:2`" +
          `\n\n[Status page](${filePreviewLink}) and [\`status\`](${filePreviewLink}).`,
      ),
    }],
  }];
}
