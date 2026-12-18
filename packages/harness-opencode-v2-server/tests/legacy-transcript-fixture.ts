// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContentClock,
  type ContentOp,
  fixtureToolCall,
  type Message as PresentedMessage,
  type MessagePage,
  type Part as PresentedPart,
  partFactToPart,
  type ToolCall,
} from "../../../tests/support/transcript-observation.ts";
import {
  fixturePageReader,
  type testPublication,
} from "../../../tests/support/transcript-publication.ts";
import type { Message, NativePart } from "../native-transcript-content.ts";
import { nativePartFact } from "../transcript-reports.ts";
import { Transcript } from "../transcript.ts";
import { MessageRecovery } from "../recovery.ts";

type LegacyOptions = Extract<
  ConstructorParameters<typeof Transcript>[0],
  { publication: unknown }
>;
type Options =
  & Omit<
    LegacyOptions,
    "createRecovery" | "readPage" | "projectPart" | "publication" | "content"
  >
  & {
    publication: ReturnType<typeof testPublication>;
    content(id: string, op: ContentOp, clock?: ContentClock): void;
  };

/** Keep the old assertions on wire rendering, with native values as input. */
export function presentedPart(
  part: NativePart,
  role: Message["role"] = "assistant",
): PresentedPart {
  if (part.kind === "tool") {
    return { ...part, call: fixtureToolCall(part.call as ToolCall) };
  }
  if ((part.kind === "text" || part.kind === "reasoning") && "blocks" in part) {
    // The real publication owns stream overlays and their already-rendered text.
    return part as PresentedPart;
  }
  if (part.kind === "external" && Array.isArray(part.activity?.body)) {
    return part as unknown as PresentedPart;
  }
  const rendered = partFactToPart({
    ...nativePartFact(part, ""),
    source: part.source,
  }, role);
  return rendered;
}

export function presentedMessage(message: Message): PresentedMessage {
  return {
    ...message,
    parts: message.parts.map((part) => presentedPart(part, message.role)),
  } as PresentedMessage;
}

export type LegacyTranscript = Omit<Transcript, "page"> & {
  page(
    id: string,
    before?: string,
    signal?: AbortSignal,
    publish?: (page: MessagePage) => void,
    foreground?: boolean,
  ): Promise<MessagePage>;
};

/** Direct native transcript fixtures awaiting conversion to the report host. */
export function legacyTranscriptFixture(options: Options): LegacyTranscript {
  return new Transcript({
    ...options,
    // These fixtures borrow OTK's replay owner. Native content is projected
    // before entering it and the fixture only reads identity/stream fields back.
    publication: options.publication as unknown as LegacyOptions["publication"],
    content: options.content as LegacyOptions["content"],
    projectPart: (part, role) =>
      presentedPart(part, role) as unknown as NativePart,
    readPage: fixturePageReader(options.publication.replay),
    createRecovery(deps: ConstructorParameters<typeof MessageRecovery>[0]) {
      return new MessageRecovery(deps);
    },
  }) as unknown as LegacyTranscript;
}
