// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, type Element, onSettled, Show } from "solid-js";
import { hoverIntent } from "../hover-intent.ts";
import type { HelpFacts } from "../tooltip.ts";
import { retainsHelpPointer, TRANSIENT_HELP } from "./help-pointer.ts";
import Popover, {
  cancelHelpOnOpen,
  canShowHelp,
  type PopoverControl,
} from "./Popover.tsx";

type Help = { text: string } | HelpFacts;
const helpAttributes = [
  "data-otk-tooltip",
  "aria-description",
  "data-otk-help-name",
  "data-otk-help-details",
  "data-otk-help-source",
];
const passive = (control: HTMLElement) =>
  control.dataset.otkTooltip === "action" ||
  control.dataset.otkTooltip === "facts";

function readHelp(control: HTMLElement): Help | undefined {
  if (control.dataset.otkTooltip === "facts") {
    const { otkHelpName, otkHelpDetails, otkHelpSource } = control.dataset;
    if (otkHelpName) {
      return {
        name: otkHelpName,
        details: otkHelpDetails ?? "",
        source: otkHelpSource ?? "",
      };
    }
  } else if (control.dataset.otkTooltip === "action") {
    const text = control.getAttribute("aria-description");
    if (text) return { text };
  }
}

/** One passive Popover for plain action help and read-only facts. */
export default function TooltipHost(): Element {
  const [help, setHelp] = createSignal<Help>({ text: "" });
  const facts = () => {
    const content = help();
    return "name" in content ? content : undefined;
  };
  const text = () => {
    const content = help();
    return "text" in content ? content.text : "";
  };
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
      const content = candidate && readHelp(candidate);
      if (content) setHelp(content);
      else hide();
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
        closeOn: TRANSIENT_HELP.closeOn,
        open: (reason) => {
          if (
            !canShowHelp(next) || visible ||
            (reason === "keyboard" && !next.matches(":focus-visible"))
          ) return;
          const content = readHelp(next);
          if (!content) return;
          visible = true;
          setHelp(content);
          const { x, y, width, height } = next.getBoundingClientRect();
          surface.open({ origin: next, x, y, width, height }, reason);
        },
        close: hide,
      });
      if (next) {
        updates.observe(next, {
          attributes: true,
          attributeFilter: helpAttributes,
        });
      }
    };
    const target = (event: Event) => {
      const el = event.target;
      if (
        retainsHelpPointer(
          event.type,
          el instanceof Node && surface.contains(el),
        )
      ) return;
      if (event.type === "pointerdown") {
        hide();
        return;
      }
      const control = el instanceof globalThis.Element
        ? el.closest<HTMLElement>("[data-otk-tooltip]")
        : null;
      switchTo(
        control && passive(control) && canShowHelp(control)
          ? control
          : undefined,
      );
    };
    const releaseAdmission = cancelHelpOnOpen(document, () => switchTo());
    document.addEventListener("pointerover", target, options);
    // Capture focus before focusin reaches the per-anchor hover/focus owner.
    document.addEventListener("focus", target, options);
    document.addEventListener("pointerdown", target, options);
    document.addEventListener("click", hide, options);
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
