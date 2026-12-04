// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../tooltip.ts";
import { focusControl } from "../../keyboard/focus.ts";
import "./Dialog.css" with { type: "text" };
import { type Element, onSettled } from "solid-js";
import {
  commandHints,
  ownedCommand,
  useCommandPorts,
} from "../../keyboard/context.tsx";
import { CloseIcon } from "../ChromeIcons.tsx";
import Surface from "./Surface.tsx";

export default function Dialog(props: {
  id: string;
  title: string;
  size?: "form" | "standard" | "editor";
  origin?: HTMLElement;
  onClose(): void;
  onClosed?(): void;
  onModal?(element?: HTMLDialogElement): void;
  actions?: Element;
  children: Element;
}): Element {
  const ports = useCommandPorts();
  const hints = commandHints(ports);
  let dialog!: HTMLDialogElement;
  const closeTitle = `Close ${props.title}`;
  const close = ownedCommand(ports, {
    id: `${props.id}.close`,
    title: closeTitle,
    description:
      `${props.title} - close this dialog and return to the originating control.`,
    category: "Dialogs",
    run: () => props.onClose(),
  });
  onSettled(() => {
    const prior = props.origin ?? document.activeElement as HTMLElement | null;
    const originID = prior?.id;
    dialog.showModal();
    props.onModal?.(dialog);
    const release = ports.keyboard?.layer(`${props.id}.close`, () => true, 30);
    return () => {
      release?.();
      props.onModal?.();
      dialog.close();
      // Content publication can replace the opening control during the modal.
      const origin = originID
        ? document.getElementById(originID) ?? prior
        : prior;
      const options = {
        focusVisible: ports.keyboard?.focusOwner.modality() === "pointer"
          ? false
          : undefined,
      };
      if (ports.keyboard) {
        // A closed dialog can retain its active input until DOM removal.
        // That input belongs to the closing surface, not a newer editor.
        ports.keyboard.focusOwner.surfaceClosed(
          origin,
          true,
          options,
          dialog.contains(document.activeElement),
        );
      } else focusControl(origin, options);
    };
  });
  return (
    <dialog
      class="otk-dialog"
      data-size={props.size ?? "standard"}
      data-dialog={props.id}
      aria-label={props.title}
      ref={(el) => {
        dialog = el;
      }}
      onCancel={(event) => {
        event.preventDefault();
        void close();
      }}
      onClose={() => props.onClosed?.()}
    >
      <Surface
        layout="dialog"
        fullHeight={props.size === "editor"}
        actions={props.actions}
        title={<h2 class="otk-control-label">{props.title}</h2>}
        titleAction={
          <button
            type="button"
            class="otk-icon-button"
            {...tooltip(hints.tooltip(close.commandId))}
            onClick={() => void close()}
            aria-label={closeTitle}
          >
            <CloseIcon />
          </button>
        }
      >
        {props.children}
      </Surface>
    </dialog>
  );
}
