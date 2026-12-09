// SPDX-License-Identifier: LGPL-3.0-only
import {
  arrayReadCodec,
  catalogFileCodec,
  catalogModelCodec,
  clockReadCodec,
  deliveryReadCodec,
  historyAttachmentCodec,
  identityReadCodec,
  imageAttachmentCodec,
  imageListCodec,
  type ProviderReadCodecs,
  type ProviderReadKinds,
  sessionListReadCodec,
  sessionMetadataReadCodec,
} from "@otk/harness";
import { messagePrefetchCodec } from "./message-prefetch.ts";

/** These reads have separate native capacity and never borrow digest idle slots. */
export const opencodeV1IsolatedReads: ReadonlySet<keyof ProviderReadKinds> =
  new Set(["catalog.models"]);

/** Codecs matching this native sink's selected transient readers. */
export const opencodeV1ReadCodecs: ProviderReadCodecs = {
  "supervision.deliveries": deliveryReadCodec,
  "supervision.delivered": arrayReadCodec(),
  "catalog.project": arrayReadCodec(),
  "catalog.repository": arrayReadCodec(),
  "supervision.terminals": arrayReadCodec(),
  "supervision.terminalsByID": arrayReadCodec(),
  "opcv1.message.prefetch": messagePrefetchCodec,
  "identity.batch": identityReadCodec,
  "sessions.list": sessionListReadCodec,
  "sessions.metadata": sessionMetadataReadCodec,
  "message.clock": clockReadCodec,
  "history.list": arrayReadCodec(),
  "history.entries": arrayReadCodec(),
  "history.attachments": historyAttachmentCodec,
  "images.list": imageListCodec,
  "images.attachment": imageAttachmentCodec,
  "catalog.agents": arrayReadCodec(),
  "catalog.commands": arrayReadCodec(),
  "catalog.skills": arrayReadCodec(),
  "catalog.models": catalogModelCodec,
  "catalog.resources": arrayReadCodec(),
  "catalog.questions": arrayReadCodec(),
  "activity.status": arrayReadCodec(),
  "activity.permissions": arrayReadCodec(),
  "catalog.files": catalogFileCodec,
};
