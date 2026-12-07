// SPDX-License-Identifier: LGPL-3.0-only
import {
  createEntityStateStore,
  operationFailure,
  RequestFailure,
} from "@otk/client";
import { DEFAULT_PREFS, sessionMissingReason } from "@otk/protocol";
import { onCleanup } from "solid-js";
import { applicationNotifications } from "../../shell/notifications.ts";
import Toasts from "../../components/Toasts.tsx";
import { useDisclosures } from "../../components/Disclosure.tsx";
import { CommandProvider } from "../../keyboard/context.tsx";
import { noticeSessionCommands } from "./notice-session.ts";

/** Plan decision 3 and addendum 2: one notice per cause, through the shipped
 * Notice Center, for one session, named sessions and unnamed sessions. */
export default function NoticeCauses() {
  const entities = createEntityStateStore({ read: () => ({}) });
  const commands = noticeSessionCommands({
    sidecarId: "local",
    sessionID: "opcv2-ses_single",
  });
  const notifications = applicationNotifications({
    disclosures: useDisclosures(),
    commands,
    prefs: () => ({
      ...DEFAULT_PREFS,
      "notify.os": false,
      "notify.sound": false,
    }),
    selection: () => undefined,
    viewing: () => false,
    connection: () => {
      throw new Error("No connection is acquired by this scene");
    },
    entry: () => undefined,
    observeEntries: () => () => {},
    entities: () => entities,
  });
  onCleanup(() => entities.stop());
  onCleanup(() => notifications.stop());
  const raise = (cause: string, sessionID: string, label?: string) =>
    notifications.report(operationFailure(
      new RequestFailure({
        code: "session.missing",
        retry: "none",
        diagnosticID: `${cause}-${sessionID}`,
        facts: {
          actionLabel: "Loading messages",
          target: {
            sidecarId: "local",
            sessionID,
            ...(label ? { label } : {}),
          },
          reason: sessionMissingReason(1),
          revision: "1",
        },
      }),
      // The transcript owner's declaration: its reason agrees with the count.
      { notice: { cause, revision: "1", reason: sessionMissingReason } },
    ));
  // The toast model keeps these before the view mounts.
  raise("single", "opcv2-ses_single", "Release notes");
  for (const [n, label] of ["Alpha", "Beta", "Gamma"].entries()) {
    raise("named", `opcv2-ses_named${n}`, label);
  }
  for (let n = 0; n < 3; n++) raise("unnamed", `opcv2-ses_unnamed${n}`);
  return (
    <section data-notice-causes>
      <h2>One notice per cause</h2>
      <CommandProvider commands={commands}>
        <Toasts model={notifications.toast} onMore={() => {}} />
      </CommandProvider>
    </section>
  );
}
