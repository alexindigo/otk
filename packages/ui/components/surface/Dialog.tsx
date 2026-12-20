// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "../tooltip.ts";
import { afterFocusLayout, focusControl } from "../../keyboard/focus.ts";
import "./Dialog.css" with { type: "text" };
import {
  createEffect,
  createSignal,
  type Element,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import {
  commandHints,
  ownedCommand,
  useCommandPorts,
} from "../../keyboard/context.tsx";
import { CloseIcon } from "../ChromeIcons.tsx";
import ActionButton from "../ActionButton.tsx";
import ScrollRegion from "../ScrollRegion.tsx";
import { createBackdropGesture } from "./backdrop-gesture.ts";
import { dialogAction } from "./dialog-action.ts";
import Surface, { SurfaceResponse } from "./Surface.tsx";
import { dialogDismissal } from "@otk/client";

type Dismiss = (occurrence: object, afterClose?: () => void) => void;

function DialogDismissCommand(props: {
  id: string;
  title: string;
  occurrence: object;
  dismiss: Dismiss;
}) {
  const ports = useCommandPorts();
  const close = ownedCommand(ports, {
    id: props.id,
    title: `Close ${props.title}`,
    description:
      `${props.title} - close this dialog and return to the originating control.`,
    category: "Dialogs",
    run: () => props.dismiss(props.occurrence),
  });
  onSettled(() => ports.keyboard?.layer(close.commandId, () => true, 30));
  return null;
}

export default function Dialog(props: {
  occurrence?: object;
  id: string;
  title: string;
  size?: "form" | "standard" | "editor";
  contentScroll?: boolean;
  focusReturn?: "origin";
  origin?: HTMLElement;
  initialFocus?(): HTMLElement | undefined;
  onClose: Dismiss;
  onClosed?(): void;
  onModal?(element?: HTMLDialogElement): void;
  actions?: Element;
  children: Element;
  dirty?(): boolean;
  pending?(): boolean;
  reviewDetail?: string;
  request?(dismiss: (afterClose?: () => void) => void): void;
}): Element {
  const ports = useCommandPorts();
  const hints = commandHints(ports);
  let dialog!: HTMLDialogElement;
  let opener: HTMLElement | null = null;
  let openerID = "";
  const backdrop = createBackdropGesture();
  let closeButton!: HTMLButtonElement;
  let keep!: HTMLElement;
  let editingFocus: HTMLElement | null = null;
  const [review, setReview] = createSignal<
    { occurrence: object; afterClose?: () => void }
  >();
  const reviewing = () =>
    !!review() && review()?.occurrence === props.occurrence;
  const closeID = () => `${props.id}.close`;
  const dismiss: Dismiss = (occurrence, afterClose) => {
    if (occurrence !== props.occurrence || !dialog.open) return;
    switch (
      dialogDismissal({
        dirty: props.dirty?.() ?? false,
        pending: props.pending?.() ?? false,
      })
    ) {
      case "block":
        return;
      case "review":
        if (reviewing()) return;
        editingFocus = document.activeElement as HTMLElement | null;
        setReview({ occurrence, afterClose });
        afterFocusLayout(() => {
          if (reviewing() && props.occurrence === occurrence) {
            focusControl(keep);
          }
        });
        return;
      case "dismiss":
        props.onClose(occurrence, afterClose);
    }
  };
  const requestDismiss = (afterClose?: () => void) => {
    const occurrence = props.occurrence;
    if (occurrence) dismiss(occurrence, afterClose);
  };
  props.request?.(requestDismiss);
  const keepEditing = () => {
    const occurrence = props.occurrence;
    const origin = editingFocus;
    setReview(undefined);
    afterFocusLayout(() => {
      if (props.occurrence !== occurrence || reviewing()) return;
      if (!focusControl(origin)) focusControl(closeButton);
    });
  };
  const discard = () => {
    const request = review();
    if (
      request && request.occurrence === props.occurrence && !props.pending?.()
    ) {
      props.onClose(request.occurrence, request.afterClose);
    }
  };
  const hide = () => {
    if (!dialog.open) return;
    props.onModal?.();
    dialog.close();
    // Content publication can replace the opening control during the modal.
    const origin = openerID
      ? document.getElementById(openerID) ?? opener
      : opener;
    const options = {
      focusVisible: ports.keyboard?.focusOwner.modality() === "pointer"
        ? false
        : undefined,
    };
    if (ports.keyboard) {
      ports.keyboard.focusOwner.surfaceClosed(
        origin,
        options,
        dialog.contains(document.activeElement),
      );
    } else focusControl(origin, options);
    opener = null;
    openerID = "";
  };
  onCleanup(hide);
  createEffect(() => props.occurrence, (occurrence) => {
    setReview(undefined);
    editingFocus = null;
    backdrop.cancel();
    if (!occurrence) {
      hide();
      return;
    }
    if (!dialog.open) {
      opener = props.origin ?? document.activeElement as HTMLElement | null;
      openerID = opener?.id ?? "";
      dialog.showModal();
      props.onModal?.(dialog);
    } else {
      // A replacement stays in the native top layer, but adopts its own focus.
      afterFocusLayout(() => {
        if (props.occurrence !== occurrence || !dialog.open) return;
        if (!focusControl(props.initialFocus?.())) {
          focusControl(closeButton);
        }
      });
    }
  });
  const pointerDown = (event: PointerEvent) => {
    backdrop.press(
      event.pointerId,
      props.occurrence,
      event.isPrimary && event.button === 0 && event.target === dialog,
    );
  };
  const pointerUp = (event: PointerEvent) => {
    backdrop.release(
      event.pointerId,
      event.target === dialog &&
        document.elementFromPoint(event.clientX, event.clientY) === dialog,
    );
  };
  function backdropClick(event: MouseEvent) {
    const occurrence = backdrop.click(
      event.target === dialog && event.button === 0,
    );
    if (occurrence) dismiss(occurrence);
  }
  onSettled(() => {
    // The native backdrop gesture is resolved at the frame, before delegated
    // control clicks can change the active invocation.
    dialog.addEventListener("click", backdropClick);
    return () => dialog.removeEventListener("click", backdropClick);
  });
  return (
    <dialog
      class="otk-dialog"
      data-size={props.size ?? "standard"}
      data-dialog={props.id}
      data-focus-return={props.focusReturn}
      aria-label={props.title}
      ref={(el) => {
        dialog = el;
      }}
      onPointerDown={pointerDown}
      onPointerUp={pointerUp}
      onPointerCancel={backdrop.cancel}
      onCancel={(event) => {
        event.preventDefault();
        requestDismiss();
      }}
      onClose={() => {
        if (!dialog.open && props.occurrence) props.onClosed?.();
      }}
    >
      <Show when={props.occurrence} keyed>
        {(occurrence) => (
          <DialogDismissCommand
            id={closeID()}
            title={props.title}
            occurrence={occurrence}
            dismiss={dismiss}
          />
        )}
      </Show>
      <Surface
        layout="dialog"
        fullHeight={props.size === "editor"}
        title={<h2 class="otk-control-label">{props.title}</h2>}
        titleAction={
          <button
            type="button"
            ref={(element) => closeButton = element}
            class="otk-icon-button"
            {...tooltip(hints.tooltip(closeID()))}
            onClick={() => requestDismiss()}
            aria-label={`Close ${props.title}`}
          >
            <CloseIcon />
          </button>
        }
        response={() => (
          <div class="otk-dialog-content">
            <div
              class={["otk-dialog-response", {
                "is-under-review": reviewing(),
              }]}
              inert={reviewing()}
            >
              <SurfaceResponse
                actions={props.actions}
                contentScroll={props.contentScroll}
              >
                {props.children}
              </SurfaceResponse>
            </div>
            <Show when={reviewing()}>
              <ScrollRegion
                as="section"
                axis="y"
                class="otk-dialog-review"
                role="group"
                aria-label="Discard changes?"
              >
                <p>Discard changes?</p>
                <Show when={props.reviewDetail}>
                  <p>{props.reviewDetail}</p>
                </Show>
                <div class="otk-control-row">
                  <ActionButton
                    ref={(element) => keep = element}
                    action={dialogAction(keepEditing)}
                  >
                    Keep editing
                  </ActionButton>
                  <ActionButton
                    appearance="danger-primary"
                    action={dialogAction(discard)}
                  >
                    Discard
                  </ActionButton>
                </div>
              </ScrollRegion>
            </Show>
          </div>
        )}
      />
    </dialog>
  );
}
