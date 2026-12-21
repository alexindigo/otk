// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, onCleanup } from "solid-js";
import { Portal } from "@solidjs/web";
import {
  CommandHub,
  NotificationHub,
  operationFailure,
  operationFailureNote,
  type OperationReportPort,
} from "@otk/client";
import { registerToastChannel, Toasts } from "@otk/ui";

/** A public consumer composes the same operation port and toast channel as OTK. */
export function consumerNotices(commandHub?: CommandHub) {
  const [modal, setModal] = createSignal<HTMLDialogElement>();
  const report: OperationReportPort = (value) => {
    const note = operationFailureNote(value);
    if (note) hub.publish(note);
  };
  const commands = commandHub ??
    new CommandHub(undefined, undefined, undefined, report);
  const hub = new NotificationHub(
    () => ({ channels: ["toast"] }),
    (id, args) => commands.run(id, args),
    (cause, _note, action) =>
      report(operationFailure(cause, {
        facts: { actionLabel: action?.label },
      })),
  );
  const toast = registerToastChannel(hub);
  onCleanup(toast.stop);
  return {
    report,
    commands,
    hub,
    setModal,
    Host: (props: Pick<Parameters<typeof Toasts>[0], "detail">) => (
      <Portal mount={modal() ?? document.body}>
        <Toasts model={toast.model} detail={props.detail} onMore={() => {}} />
      </Portal>
    ),
  };
}
