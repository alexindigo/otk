// SPDX-License-Identifier: LGPL-3.0-only
import type { DigestNativeDb } from "./digest-db.ts";
import type { Messages } from "./messages.ts";
import { isPrompt } from "./records.ts";
import { inheritedVariant } from "./selection.ts";
import {
  partClocks,
  questionStep,
  questionTurnBoundaries,
} from "./turn-timing.ts";
import type { Info } from "./types.ts";

type NativeMetadata = ReturnType<DigestNativeDb["transcriptMetadata"]>;
type Boundary = NativeMetadata["boundaries"][number];
type QuestionStep = ReturnType<typeof questionStep>;

/** Match SQLite's collection tuple order, independent of locale. */
export function newest(
  createdA: number,
  idA: string,
  createdB: number,
  idB: string,
): number {
  return createdB - createdA || (idA < idB ? 1 : idA > idB ? -1 : 0);
}

/** The service path retains only sparse native evidence across bounded pages. */
export async function readNativeScalars(
  messages: Pick<Messages, "page">,
  sessionID: string,
  turns: readonly string[],
  signal: AbortSignal,
  batch: number,
  cutoff?: string,
): Promise<NativeMetadata> {
  const boundaries = new Map<string, Boundary>();
  const steps = new Map<string, QuestionStep[]>();
  const wanted = new Set(turns);
  let prompt: NativeMetadata["prompt"],
    created = -Infinity,
    cutoffCreated: number | undefined,
    // Native selection authority: the newest user-role message of any kind.
    selection: Info | undefined,
    promptInfo: Info | undefined;
  let before: string | undefined;
  let satisfied = false;
  do {
    signal.throwIfAborted();
    const page = await messages.page(
      sessionID,
      batch,
      before,
      undefined,
      signal,
    );
    signal.throwIfAborted();
    const records = page.items.sort(function byCreation(a, b) {
      return newest(
        a.info.time.created,
        a.info.id,
        b.info.time.created,
        b.info.id,
      );
    });
    for (const { info, parts } of records) {
      if (info.id === cutoff) cutoffCreated = info.time.created;
      if (cutoff && info.id >= cutoff) continue;
      if (
        info.role === "user" &&
        (!selection || info.time.created > selection.time.created ||
          (info.time.created === selection.time.created &&
            info.id > selection.id))
      ) selection = info;
      if (
        isPrompt(info, parts) &&
        (info.time.created > created ||
          (info.time.created === created && info.id > (prompt?.id ?? "")))
      ) {
        created = info.time.created;
        promptInfo = info;
        prompt = {
          id: info.id,
          ...(typeof info.agent === "string" ? { agent: info.agent } : {}),
          ...(info.model
            ? {
              model: {
                provider: info.model.providerID,
                model: info.model.modelID,
              },
              ...(typeof info.model.variant === "string"
                ? { variant: info.model.variant }
                : {}),
            }
            : {}),
        };
      }
      const turnID = info.parentID ?? info.id;
      if (info.role === "user") wanted.delete(info.id);
      if (
        prompt && !wanted.size && (!cutoff || cutoffCreated !== undefined)
      ) {
        satisfied = true;
        break;
      }
      if (info.role !== "assistant" || !wanted.has(turnID)) continue;
      if (!info.summary) {
        const step = questionStep(info, partClocks(parts));
        const group = steps.get(turnID);
        if (group) group.push(step);
        else steps.set(turnID, [step]);
      }
      const previous = boundaries.get(turnID);
      boundaries.set(turnID, {
        turnID,
        firstID: previous?.firstID && previous.firstID < info.id
          ? previous.firstID
          : info.id,
        lastID: previous?.lastID && previous.lastID > info.id
          ? previous.lastID
          : info.id,
        complete: info.time.completed !== undefined &&
          previous?.complete !== false,
      });
    }
    before = page.next;
  } while (before && !satisfied);
  if (prompt && selection) {
    const { id } = prompt;
    const variant = inheritedVariant(selection, promptInfo);
    prompt = {
      id,
      ...(typeof selection.agent === "string"
        ? { agent: selection.agent }
        : {}),
      ...(selection.model
        ? {
          model: {
            provider: selection.model.providerID,
            model: selection.model.modelID,
          },
          ...(variant === undefined ? {} : { variant }),
        }
        : {}),
    };
  }
  const questionSteps = [...steps.values()].flatMap(
    function chronological(group) {
      return group.reverse();
    },
  );
  const questionTurns = questionTurnBoundaries(questionSteps);
  return {
    prompt,
    boundaries: [...boundaries.values()],
    cutoffCreated,
    ...(questionTurns.length ? { questionTurns } : {}),
    ...(questionSteps.length ? { questionSteps } : {}),
  };
}
