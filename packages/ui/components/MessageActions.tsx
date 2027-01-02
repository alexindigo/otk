// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { unsettled } from "./Unsettled.tsx";
import "./MessageActions.css" with { type: "text" };
import {
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Switch,
} from "solid-js";
import type { ContextAction } from "@otk/client";
import type { ContentTarget } from "../features/transcript-context.tsx";
import { CODE_CONTROLS } from "../features/content-target.ts";
import { commandHints, useCommandPorts } from "../keyboard/context.tsx";
import { optionInvocationContext } from "../keyboard/keys.ts";
import { CheckIcon, CopyIcon, ForkIcon, RevertIcon } from "./ChromeIcons.tsx";
import { RunIcon } from "./tools/ToolIcons.tsx";
import { copyConfirmation } from "../clipboard.ts";

const actions = {
  prompt: ["prompt.revert", "prompt.copy", "prompt.recall"],
  reply: ["reply.fork", "reply.copy"],
  code: ["code.copy", "code.run"],
};
/** Data-only command consumer; availability never depends on pointer state. */
export default function MessageActions(props: {
  kind: keyof typeof actions;
  class?: string;
  density?: "default" | "compact";
  target: ContentTarget;
  failure?: "line" | "marker";
}) {
  const ports = useCommandPorts(), hints = commandHints(ports);
  const [revision, setRevision] = createSignal(0);
  const [pending, setPending] = createSignal("");
  const [copied, setCopied] = createSignal("");
  const confirmation = copyConfirmation(setCopied);
  let active = true;
  onCleanup(() => {
    active = false;
    confirmation.stop();
  });
  onSettled(() => {
    const release = ports.commands.subscribe(() =>
      setRevision((value) => value + 1)
    );
    setRevision((value) => value + 1);
    return release;
  });
  const available = createMemo((previous?: ContextAction[]) => {
    revision();
    return ports.commands.contextActionPublication(
      previous,
      {
        kind: props.kind === "code" ? CODE_CONTROLS : props.kind,
        data: props.target,
      },
      actions[props.kind],
      props.kind === "code",
    );
  });
  const run = async (action: ContextAction, event?: MouseEvent) => {
    if (pending() || action.unavailable) return;
    const { id } = action;
    if (id === "reply.fork") {
      if (!action.unsettled) {
        void ports.commands.runContext(action).catch(() => {});
      }
      return;
    }
    setPending(id);
    try {
      await ports.commands.runContext(
        action,
        optionInvocationContext(
          ports.commands.context(),
          action.optionActivation,
          event,
        ),
      );
      if (active && id.endsWith(".copy")) {
        confirmation.copied(id);
      }
    } catch {
      // The command owner delivers failure independently of this row.
    } finally {
      if (active) setPending("");
    }
  };
  return (
    <span
      class={["otk-message-action-group", props.class]}
      data-density={props.density}
    >
      <span class="otk-message-actions">
        <For each={available()} keyed={(action) => action.id}>
          {(action) => {
            const paint = () =>
              unsettled(
                action().unsettled
                  ? {
                    settled: "var(--otk-muted, currentColor)",
                    requested: "currentColor",
                  }
                  : undefined,
              );
            return (
              <button
                type="button"
                class={["otk-icon-button", paint()?.class, {
                  "otk-copy-message": action().id === "reply.copy",
                  "is-done": copied() === action().id,
                }]}
                data-message-command={action().id}
                aria-label={action().title}
                disabled={action().id !== "reply.copy" &&
                  action().unavailable !== undefined}
                aria-disabled={action().unavailable ? "true" : undefined}
                {...tooltip(
                  [
                    action().id === "code.copy"
                      ? hints.title(action().id, action().title)
                      : hints.tooltip(action().id),
                    action().unavailable,
                  ]
                    .filter(Boolean).join(" "),
                )}
                aria-busy={paint()?.["aria-busy"] ??
                  (pending() === action().id ? "true" : undefined)}
                style={paint()?.style}
                onClick={(event) => void run(action(), event)}
              >
                <Switch fallback={<CopyIcon />}>
                  <Match when={copied() === action().id}>
                    <CheckIcon />
                  </Match>
                  <Match when={action().id === "reply.fork"}>
                    <ForkIcon />
                  </Match>
                  <Match
                    when={action().id === "prompt.revert" ||
                      action().id === "prompt.recall"}
                  >
                    <RevertIcon />
                  </Match>
                  <Match when={action().id === "code.run"}>
                    <RunIcon />
                  </Match>
                </Switch>
              </button>
            );
          }}
        </For>
      </span>
      <span class="otk-copy-confirmation" role="status">
        {copied() ? "Copied" : ""}
      </span>
    </span>
  );
}
