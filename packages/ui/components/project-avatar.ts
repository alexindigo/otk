// SPDX-License-Identifier: LGPL-3.0-only
export type ProjectAvatarFace =
  | { kind: "image"; src: string }
  | { kind: "initial"; text: string }
  | { kind: "none" };

/** Choose whether a project avatar renders its image, an initial, or nothing. */
export function projectAvatarFace(input: {
  name: string;
  src?: string;
  failed?: string;
  fallback?: "initial" | "none";
}): ProjectAvatarFace {
  if (input.src && input.src !== input.failed) {
    return { kind: "image", src: input.src };
  }
  if (input.fallback === "none") return { kind: "none" };
  const text = new Intl.Segmenter(undefined, { granularity: "grapheme" })
    .segment(input.name.trim())[Symbol.iterator]().next().value?.segment
    .toLocaleUpperCase() ?? "";
  return { kind: "initial", text };
}
