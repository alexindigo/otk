// SPDX-License-Identifier: LGPL-3.0-only
import {
  arrayReadCodec,
  catalogFileCodec,
  catalogModelCodec,
  historyAttachmentCodec,
  identityReadCodec,
  imageAttachmentCodec,
  imageListCodec,
  type ProviderReadCodecs,
  sessionListReadCodec,
} from "@otk/harness";

/** Compatibility codecs for V1 transient results on the OTK worker transport. */
export const v1ReadCodecs: ProviderReadCodecs = {
  "catalog.project": arrayReadCodec(),
  "catalog.repository": arrayReadCodec(),
  "identity.batch": identityReadCodec,
  "sessions.list": sessionListReadCodec,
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
