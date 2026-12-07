// SPDX-License-Identifier: LGPL-3.0-only
import {
  type CommandHub,
  createImageReads,
  type ImageReadSource,
} from "@otk/client";
import { solidState } from "../state/binding.ts";

// The app's shared command registry supplies the composition identity for
// independently mounted parts, panels and dialogs.
const scopes = new WeakMap<CommandHub, ReturnType<typeof createImageReads>>();

export function imageRead(commands: CommandHub, source: ImageReadSource) {
  let reads = scopes.get(commands);
  if (!reads) {
    scopes.set(
      commands,
      reads = createImageReads(async ({ src, attachment }) => {
        const response = await fetch(src, { credentials: "include" });
        if (attachment && response.status === 404) return null;
        if (!response.ok) throw new Error("Image unavailable");
        const blob = await response.blob();
        if (!blob.type.startsWith("image/")) {
          throw new Error("Image unavailable");
        }
        return await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
      }, solidState),
    );
  }
  return reads(source);
}
