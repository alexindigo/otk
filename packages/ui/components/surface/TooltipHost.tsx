// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, type Element, onSettled, Show } from "solid-js";
import { hoverIntent } from "../hover-intent.ts";
import { TRANSIENT_HELP } from "./help-pointer.ts";
import {
  resolveTooltipAnchorBox,
  type TooltipPoint,
} from "./help-placement.ts";
import Popover, {
  anchorBounds,
  cancelHelpOnOpen,
  canShowHelp,
  type PopoverControl,
} from "./Popover.tsx";
import {
  createTooltipSession,
  TOOLTIP_HELP_ATTRIBUTES,
  type TooltipHelp,
} from "./tooltip-session.ts";

function tooltipAnchor(origin: HTMLElement, point?: TooltipPoint) {
  return {
    origin,
    ...resolveTooltipAnchorBox(anchorBounds(origin), point),
  };
}

/** One passive Popover for plain action help and read-only facts. */
export default function TooltipHost(): Element {
  const [help, setHelp] = createSignal<TooltipHelp>({ text: "" });
  const facts = () => {
    const content = help();
    return "name" in content ? content : undefined;
  };
  const text = () => {
    const content = help();
    return "text" in content ? content.text : "";
  };
  let session: ReturnType<typeof createTooltipSession> | undefined;
  function closed() {
    session?.closed();
  }
  let surface!: PopoverControl;
  onSettled(() => {
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    const intent = hoverIntent(document.documentElement, {
      delegated: true,
      closeOn: TRANSIENT_HELP.closeOn,
      open: () => session?.rested(),
      close: () => session?.dismiss(),
    });
    session = createTooltipSession({
      canShow: canShowHelp,
      intent: {
        rest: (element) => {
          intent.retarget(element);
          intent.rest();
        },
        cancel: intent.cancel,
        leave: (event) => {
          intent.leaveAnchor(event, false);
        },
      },
      hitTest: ({ x, y }) => document.elementFromPoint(x, y),
      watch: (element, changed) => {
        const updates = new MutationObserver(changed);
        updates.observe(element, {
          attributes: true,
          attributeFilter: TOOLTIP_HELP_ATTRIBUTES,
        });
        return () => updates.disconnect();
      },
      onOpen: (element, content, reason, point) => {
        setHelp(content);
        surface.open(tooltipAnchor(element, point), reason);
      },
      onUpdate: (element, content, reason, point) => {
        setHelp(content);
        const anchor = tooltipAnchor(element, point);
        if (!surface.update(anchor)) surface.open(anchor, reason);
      },
      onClose: () => surface.close(false),
    });
    const owner = session;
    function pointer(event: PointerEvent) {
      owner.pointer(
        event.target,
        { x: event.clientX, y: event.clientY },
        event.type === "pointermove",
      );
    }
    function keydown(event: KeyboardEvent) {
      if (
        event.key === "Escape" || event.key === "Enter" || event.key === " "
      ) owner.dismiss();
    }
    const releaseAdmission = cancelHelpOnOpen(document, owner.dismiss);
    document.addEventListener("pointerover", pointer, options);
    document.addEventListener("pointermove", pointer, options);
    document.addEventListener(
      "pointerout",
      (event) => owner.pointerOut(event.relatedTarget),
      options,
    );
    document.addEventListener(
      "focus",
      (event) => owner.focus(event.target),
      options,
    );
    document.addEventListener(
      "blur",
      (event) => owner.blur(event.target),
      options,
    );
    document.addEventListener("pointerdown", owner.dismiss, options);
    document.addEventListener("click", owner.dismiss, options);
    document.addEventListener(
      "scroll",
      (event) => owner.scroll(event.target),
      options,
    );
    document.addEventListener("keydown", keydown, options);
    globalThis.addEventListener("resize", owner.dismiss, options);
    globalThis.addEventListener("blur", owner.dismiss);
    return () => {
      listeners.abort();
      releaseAdmission();
      globalThis.removeEventListener("blur", owner.dismiss);
      owner.dispose();
      intent.dispose();
      session = undefined;
    };
  });
  return (
    <Popover
      label="Control help"
      tooltipOnly
      helpPlacement={TRANSIENT_HELP.place}
      onClose={closed}
      control={(control) => surface = control}
    >
      <Show
        when={facts()}
        fallback={<span class="otk-action-help">{text()}</span>}
      >
        {(value) => (
          <span class="otk-help-facts">
            <strong>{value().name}</strong>
            <Show when={value().details}>
              <span class="otk-help-details">{value().details}</span>
            </Show>
            <Show when={value().source}>
              <span class="otk-help-source">{value().source}</span>
            </Show>
          </span>
        )}
      </Show>
    </Popover>
  );
}
