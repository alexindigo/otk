// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, type Element, onSettled } from "solid-js";
import { hoverIntent } from "../hover-intent.ts";
import Popover, {
  cancelHelpOnOpen,
  canShowHelp,
  type PopoverControl,
} from "./Popover.tsx";

/** One passive Popover for action help; fact previews carry their own help. */
export default function TooltipHost(): Element {
  const [text, setText] = createSignal("");
  let visible = false;
  const closed = () => {
    visible = false;
  };
  let surface!: PopoverControl;
  onSettled(() => {
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    let intent: ReturnType<typeof hoverIntent> | undefined;
    let candidate: HTMLElement | undefined;
    const updates = new MutationObserver(() => {
      if (!visible) return;
      const description = candidate?.getAttribute("aria-description");
      if (description && candidate?.dataset.otkTooltip === "action") {
        setText(description);
      } else hide();
    });
    const hide = () => {
      intent?.cancel();
      if (!visible) return;
      closed();
      surface.close(false);
    };
    const switchTo = (next?: HTMLElement) => {
      if (candidate === next) return;
      hide();
      intent?.dispose();
      updates.disconnect();
      candidate = next;
      intent = next && hoverIntent(next, {
        open: (reason) => {
          if (
            !canShowHelp(next) || visible ||
            (reason === "keyboard" && !next.matches(":focus-visible"))
          ) return;
          const description = next.getAttribute("aria-description");
          if (!description) return;
          visible = true;
          setText(description);
          const { x, y, width, height } = next.getBoundingClientRect();
          surface.open({ origin: next, x, y, width, height }, reason);
        },
        close: hide,
      });
      if (next) {
        updates.observe(next, {
          attributes: true,
          attributeFilter: ["aria-description", "data-otk-tooltip"],
        });
      }
    };
    const target = (event: Event) => {
      const el = event.target;
      const control = el instanceof globalThis.Element
        ? el.closest<HTMLElement>("[data-otk-tooltip]")
        : null;
      switchTo(
        control?.dataset.otkTooltip === "action" && canShowHelp(control)
          ? control
          : undefined,
      );
    };
    const releaseAdmission = cancelHelpOnOpen(document, () => switchTo());
    document.addEventListener("pointerover", target, options);
    // Capture focus before focusin reaches the per-anchor hover/focus owner.
    document.addEventListener("focus", target, options);
    document.addEventListener("pointerdown", hide, options);
    document.addEventListener("scroll", hide, options);
    globalThis.addEventListener("resize", hide, options);
    document.addEventListener("keydown", (event) => {
      if (
        event.key === "Escape" || event.key === "Enter" || event.key === " "
      ) hide();
    }, options);
    globalThis.addEventListener("blur", hide, options);
    return () => {
      listeners.abort();
      releaseAdmission();
      updates.disconnect();
      intent?.dispose();
    };
  });
  return (
    <Popover
      label="Control help"
      tooltipOnly
      onClose={closed}
      control={(control) => surface = control}
    >
      <span class="otk-action-help">{text()}</span>
    </Popover>
  );
}
