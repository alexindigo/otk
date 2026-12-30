// SPDX-License-Identifier: LGPL-3.0-only
import { randomID } from "@otk/protocol";
import type { ActionControl, CommandAvailability } from "./commands.ts";
import type { Chip, Draft, DraftChange } from "./drafts.ts";
import {
  inlineChip,
  insertChip,
  nextImageAttachmentName,
} from "./draft-content.ts";
import { attachmentFailure, errorFeedback } from "./failure-features.ts";
import { RequestFailure } from "./failures.ts";
import { createState, type StateFactory } from "./state.ts";

/** Project ready upload bytes for both the pill thumbnail and the preview. */
export function draftImageSource(
  part: Chip["part"],
): { name: string; url: string } | undefined {
  if (
    part.kind === "file" && part.source === "upload" &&
    part.mime.startsWith("image/") && part.dataBase64
  ) {
    return {
      name: part.name,
      url: `data:${part.mime};base64,${part.dataBase64}`,
    };
  }
}

/** Inline image pills use a crisp icon; historical tray pills keep thumbnails. */
export function inlineImageChip(chip: Chip): boolean {
  return inlineChip(chip) && chip.part.kind === "file" &&
    "mime" in chip.part && chip.part.mime.startsWith("image/");
}

export interface DraftImage {
  key: string;
  name: string;
  mime: string;
  read(): Promise<Extract<Chip["part"], { source: "upload" }>>;
}
export interface DraftImageComposer {
  title(): string;
  draft(): Draft;
  collapsed(): boolean;
  suspended(): boolean;
  change(
    change: DraftChange,
    caret: (draft: Draft) => number | undefined,
  ): Draft;
  settle(change: DraftChange): Draft;
  focus(): void;
}

export interface DraftImages {
  mount(key: string, owner: DraftImageComposer): () => void;
  action(
    image: () => DraftImage,
    afterAdd?: () => void | Promise<void>,
  ): ActionControl & { help(): string };
}

function retryableImage(chip: Chip): boolean {
  return !chip.pending && !!(chip.error || chip.validation);
}

function blocksImage(draft: Draft, key: string): boolean {
  return draft.chips.some((chip) =>
    chip.imageSourceKey === key && !retryableImage(chip)
  );
}

/** Borrow the selected session's mounted composer; drafts are never copied here. */
export function createDraftImages(
  selected: () => string | undefined,
  factory: StateFactory = createState,
): DraftImages {
  const { state, update, subscribe } = factory<{
    mounted?: { key: string; composer: DraftImageComposer; token: symbol };
  }>({});
  const composer = () => {
    const mounted = state.mounted;
    return mounted && mounted.key === selected() ? mounted.composer : undefined;
  };
  const reason = (
    target: DraftImageComposer | undefined,
    image: DraftImage,
  ) => {
    if (!target) {
      return selected()
        ? "The selected session has no editable composer."
        : "No session is selected.";
    }
    if (target.collapsed()) {
      return "Join the conversation in this helper session first.";
    }
    if (target.suspended() || target.draft().editor) {
      return "The composer isn't editable right now.";
    }
    if (target.draft().mode !== "normal") {
      return "Switch to the normal prompt first.";
    }
    if (blocksImage(target.draft(), image.key)) {
      return "This image is already in your draft.";
    }
  };
  return {
    mount(key: string, owner: DraftImageComposer) {
      const token = Symbol();
      update((state) => {
        state.mounted = { key, composer: owner, token };
      });
      return () => {
        if (state.mounted?.token === token) {
          update((state) => {
            state.mounted = undefined;
          });
        }
      };
    },
    action(
      image: () => DraftImage,
      afterAdd?: () => void | Promise<void>,
    ): ActionControl & { help(): string } {
      const availability = (): CommandAvailability => {
        const unavailable = reason(composer(), image());
        return unavailable
          ? { available: false, reason: unavailable }
          : { available: true };
      };
      return {
        availability,
        subscribe,
        help: () => {
          const target = composer(), unavailable = reason(target, image());
          return unavailable
            ? `Add to prompt - unavailable: ${unavailable}`
            : `Add to prompt - attach this image to your draft in ${
              target!.title()
            }${afterAdd ? " and close the preview" : ""}.`;
        },
        async run() {
          const target = composer(),
            source = image(),
            unavailable = reason(target, source);
          if (!target || unavailable) {
            return {
              kind: "refused",
              feedback: errorFeedback(
                unavailable ?? "No session is selected.",
              )!,
            };
          }
          const id = randomID();
          let name = source.name;
          let added = false;
          target.change(function insertImage(current) {
            if (blocksImage(current, source.key)) return current;
            const failed = current.chips.find((chip) =>
              chip.imageSourceKey === source.key && retryableImage(chip)
            );
            const chips = current.chips.filter((chip) => chip !== failed);
            name = failed && inlineChip(failed) && "name" in failed.part
              ? failed.part.name
              : nextImageAttachmentName(chips, source.name, source.mime);
            added = true;
            const part = {
              kind: "file",
              source: "upload",
              name,
              mime: source.mime,
              dataBase64: "",
            } as const;
            if (failed && inlineChip(failed)) {
              return {
                ...current,
                chips: current.chips.map((chip) =>
                  chip === failed
                    ? {
                      id,
                      label: failed.label,
                      start: failed.start,
                      end: failed.end,
                      part,
                      imageSourceKey: source.key,
                      pending: true,
                    }
                    : chip
                ),
              };
            }
            const next = insertChip(
              { ...current, chips },
              current.input.length,
              current.input.length,
              `@${name}`,
              part,
            );
            const chip = next.chips.find((chip) =>
              chip.start === current.input.length && chip.label === `@${name}`
            )!;
            const pending: Chip = {
              ...chip,
              id,
              imageSourceKey: source.key,
              pending: true,
            };
            return {
              ...next,
              chips: next.chips.map((value) =>
                value === chip ? pending : value
              ),
            };
          }, (draft) => added ? draft.input.length : undefined);
          if (!added) return { kind: "shown" };
          const patch = (value: Partial<Chip>) =>
            target.settle((current) =>
              current.chips.some((chip) => chip.id === id)
                ? {
                  ...current,
                  chips: current.chips.map((chip) =>
                    chip.id === id ? { ...chip, ...value } : chip
                  ),
                }
                : current
            );
          // Bytes are a follow-up, after the session-bound write has published.
          void (async () => {
            try {
              patch({ part: { ...await source.read(), name }, pending: false });
            } catch (cause) {
              patch(
                cause instanceof RequestFailure &&
                  cause.failure.code === "attachment.upload-size"
                  ? { pending: false, validation: "upload-size" }
                  : {
                    pending: false,
                    error: attachmentFailure(cause, source.name),
                  },
              );
            }
          })();
          if (afterAdd) {
            await afterAdd();
            if (composer() === target) target.focus();
          }
          return { kind: "shown" };
        },
      };
    },
  };
}
