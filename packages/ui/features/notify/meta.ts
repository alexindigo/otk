// SPDX-License-Identifier: LGPL-3.0-only
import {
  type FailurePresentation,
  hashFor,
  type Note,
  notificationBody,
  notificationSessionLabel,
} from "@otk/client";

/** Borrow the notification's captured location and offered destination. */
export function toastMeta(note: Note, failure?: FailurePresentation) {
  const location = note.location;
  const unknownSession = location || note.operation?.label
    ? undefined
    : note.operation?.sessionID;
  const offers = unknownSession
    ? []
    : note.actions.filter(({ command }) =>
      command === "session.open" || command === "session.open-pending"
    );
  const open = offers.find((action) => action.default) ?? offers[0];
  const session = location && notificationSessionLabel(location);
  const headingTarget = unknownSession
    ? notificationBody(note)
    // A synthetic "OTK" failure label does not name an explicit Open offer.
    : note.referenceOnly && note.operation?.label
    ? note.operation.label
    : open && !failure?.value.facts?.target
    ? note.body
    : failure?.target.label ?? note.body;
  return {
    location,
    session,
    unknownSession,
    open,
    href: open?.command === "session.open"
      ? failure?.target.href ??
        (note.referenceOnly && note.sessionRef
          ? hashFor({
            sidecarId: note.sessionRef.sidecar,
            sessionID: note.sessionRef.session,
          })
          : undefined)
      : undefined,
    headingTarget,
  };
}
