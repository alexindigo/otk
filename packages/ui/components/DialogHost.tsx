// SPDX-License-Identifier: LGPL-3.0-only
import { createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import { ownedCommand, useCommandPorts } from "../keyboard/context.tsx";
import { useUiRegistries } from "../registries/context.tsx";
import Dialog from "./surface/Dialog.tsx";
import type { DialogGuard, DialogProps } from "../registries/shell.ts";

interface OpenDialog {
  id: string;
  input: unknown;
  origin?: HTMLElement;
  guard?: DialogGuard;
  initialFocus?: HTMLElement;
}

/** A single owner for registered dialogs, including external feature dialogs. */
export default function DialogHost(
  props: {
    onChange?(id: string): void;
    onModal?(element?: HTMLDialogElement): void;
  },
): import("solid-js").Element {
  const { dialogs } = useUiRegistries(), ports = useCommandPorts();
  const [opened, setOpened] = createSignal<OpenDialog>();
  const ended = new WeakSet<OpenDialog>();
  const end = (owner: OpenDialog) => {
    if (ended.has(owner)) return;
    ended.add(owner);
    dialogs.resolve(owner.id)?.ended?.(owner.input);
  };
  const replace = (next?: OpenDialog) => {
    const previous = opened();
    setOpened(next);
    props.onChange?.(next?.id ?? "");
    if (previous) end(previous);
  };
  const close = (owner = opened()) => {
    if (owner && opened() === owner && !ended.has(owner)) replace();
  };
  let requestDismiss: ((afterClose?: () => void) => void) | undefined;
  const active = createMemo(() => {
    const owner = opened();
    if (!owner) return;
    const definition = dialogs.resolve(owner.id)!;
    const dialogProps: DialogProps = {
      input: owner.input,
      close: () => close(owner),
      requestDismiss: (afterClose) => {
        if (opened() === owner) requestDismiss?.(afterClose);
      },
      guard: (policy) => owner.guard = policy,
      initialFocus: (control) => owner.initialFocus = control,
    };
    return { owner, definition, dialogProps };
  });
  onCleanup(() => {
    const owner = opened();
    if (owner) end(owner);
  });
  ownedCommand(ports, {
    id: "dialog.open",
    title: "Open dialog",
    category: "Dialogs",
    arguments: { type: "object", properties: { id: { type: "string" } } },
    enabled: (_ctx, request?: { id: string; input?: unknown }) =>
      !request || !!dialogs.resolve(request.id),
    run: (_ctx, request: { id: string; input?: unknown }) => {
      if (!dialogs.resolve(request.id)) {
        throw new Error(`Unknown dialog: ${request.id}`);
      }
      const owner = {
        id: request.id,
        input: request.input,
        origin: opened()?.origin ??
          (document.activeElement as HTMLElement | null) ?? undefined,
      };
      replace(owner);
      return { close: () => close(owner) };
    },
  });
  ownedCommand(ports, {
    id: "dialog.close",
    title: "Close dialog",
    category: "Dialogs",
    run: () => requestDismiss?.(),
  });
  const title = () => {
    const entry = active();
    if (!entry) return "";
    const { definition, owner } = entry;
    return typeof definition.title === "function"
      ? definition.title(owner.input)
      : definition.title ?? definition.id;
  };
  const actions = createMemo(() => {
    const entry = active();
    return untrack(() => entry?.definition.actions?.(entry.dialogProps));
  });
  return (
    <Dialog
      occurrence={active()}
      size={active()?.definition.size}
      scroll={active()?.definition.contentScroll ? "content" : undefined}
      focusReturn={active()?.definition.focusReturn}
      id={active()?.definition.commandId ?? active()?.definition.id ?? ""}
      origin={active()?.owner.origin}
      initialFocus={() => active()?.owner.initialFocus}
      title={title()}
      dirty={() => {
        const entry = active();
        return entry?.owner.guard?.dirty?.() ??
          entry?.definition.dirty?.(entry.owner.input) ?? false;
      }}
      pending={() => {
        const entry = active();
        return entry?.owner.guard?.pending?.() ??
          entry?.definition.pending?.(entry.owner.input) ?? false;
      }}
      request={(request) => requestDismiss = request}
      reviewDetail={active()?.definition.reviewDetail}
      actions={actions()}
      onClosed={() => close()}
      onModal={props.onModal}
      onClose={(occurrence, afterClose) => {
        const entry = active();
        if (!entry || entry !== occurrence) return;
        const { definition, owner, dialogProps } = entry;
        const finish = () => {
          if (opened() !== owner) return;
          dialogProps.close();
          afterClose?.();
        };
        if (definition.dismiss) definition.dismiss(owner.input, finish);
        else finish();
      }}
    >
      <Show when={active()} keyed>
        {(entry) => entry.definition.component(entry.dialogProps)}
      </Show>
    </Dialog>
  );
}
