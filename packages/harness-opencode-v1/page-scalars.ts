// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { MessagePageFacts, ModelFact } from "@otk/contract";

/** The producer's page boundary and generation travel as an opaque witness. */
export interface ScalarPage {
  session: string;
  epoch: string;
  turns: readonly string[];
  cutoff?: string;
  oldest?: { messageID: string; created: number };
  next?: string;
  cachedBefore?: string;
  order?: number;
}

export function decodeScalarPage(witness: string): ScalarPage | undefined {
  try {
    const value = parseJson<ScalarPage>(witness);
    if (
      !value || typeof value.session !== "string" ||
      typeof value.epoch !== "string" || !Array.isArray(value.turns) ||
      value.turns.some((id: unknown) => typeof id !== "string") ||
      (value.oldest !== undefined &&
        (!value.oldest || typeof value.oldest.messageID !== "string" ||
          !Number.isFinite(value.oldest.created))) ||
      (value.cutoff !== undefined && typeof value.cutoff !== "string") ||
      (value.next !== undefined && typeof value.next !== "string") ||
      (value.cachedBefore !== undefined &&
        typeof value.cachedBefore !== "string") ||
      (value.order !== undefined &&
        (!Number.isSafeInteger(value.order) || value.order < 0))
    ) return;
    return value;
  } catch {
    return;
  }
}

export function scalarFacts(metadata?: {
  prompt?: { id: string; agent?: string; model?: ModelFact; variant?: string };
  boundaries: NonNullable<MessagePageFacts["replyRanges"]>;
  questionSteps?: MessagePageFacts["questionSteps"];
}): MessagePageFacts {
  const prompt = metadata?.prompt;
  return {
    activePrompt: prompt && {
      messageID: prompt.id,
      agent: prompt.agent,
      model: prompt.model,
      variant: prompt.variant,
    },
    replyRanges: metadata?.boundaries.length ? metadata.boundaries : undefined,
    questionSteps: metadata?.questionSteps,
  };
}
