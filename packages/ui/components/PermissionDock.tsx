// SPDX-License-Identifier: LGPL-3.0-only
import { commandHints } from "../keyboard/context.tsx";
import { tooltip } from "./tooltip.ts";
import {
  createPrimaryAction,
  type requestIdle,
  requestRefusal,
} from "@otk/client";
import type { Feedback, RequestResponse } from "@otk/client";
import PrimaryAction from "./PrimaryAction.tsx";
import { bindPrimaryAction } from "../state/primary-action.ts";
import "./PermissionDock.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import Takeover from "./surface/Takeover.tsx";
import type { DockRegistry } from "../registries/renderers.ts";
export function registerPermissionDock(docks: DockRegistry): void {
  docks.register({
    id: "permissions",
    capability: "permissions",
    render: (inputs) => inputs.permissions,
  });
}
import {
  createEffect,
  createSignal,
  For,
  Match,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import type { PermissionRequest } from "@otk/protocol";
import type { PermissionReply } from "@otk/protocol";
import { ownedCommand, useCommandPorts } from "../keyboard/context.tsx";
import RequestDismiss from "./RequestDismiss.tsx";
import { bindDirtyInput } from "../state/dirty-input.ts";
import PermissionSummary from "./PermissionSummary.tsx";
import RequestAge from "./RequestAge.tsx";
import type { TakeoverPorts } from "../registries/shell.ts";

export interface PermissionDockInputs {
  server?: string;
  connected?: boolean;
  feedback?: Feedback;
  response?: RequestResponse;
  message: string;
  onMessage(value: string): void;
  onBeforeReply(): void;
  onReplyFailure(error: unknown): void;
}

export default function PermissionDock(
  props: PermissionDockInputs & {
    request: PermissionRequest;
    held?: boolean;
    reserved?: number;
    measure?(element: HTMLElement): () => void;
    activity?: ReturnType<typeof requestIdle>;
    notice?: () => import("solid-js").Element;
    focusNotice?(): void;
    opened?: TakeoverPorts["opened"];
    childTitle?: string;
    where?: string;
    onReply(input: PermissionReply): Promise<void>;
    onDismiss?(): void;
    onDirty(value: boolean, input?: string): void;
  },
): import("solid-js").Element {
  const [mode, setMode] = createSignal<"normal" | "always" | "reject">(
    "normal",
  );
  const message = () => props.message;
  const response = () => props.response;
  const pending = () => response()?.state === "sending";
  const feedbackPending = {
    kind: "pending",
    text: "Sending response...",
  } as const;
  let active = true,
    card!: HTMLElement,
    pendingStatus: { focus(): void } | undefined,
    first: HTMLButtonElement | undefined;
  bindDirtyInput(
    () => ({ dirty: !!message(), text: message() }),
    (dirty, text) => props.onDirty(dirty, text),
  );
  createEffect(
    () => ({ pending: pending(), feedback: props.feedback }),
    (value) => {
      if (value.pending && !props.held) {
        onSettled(() => {
          if (pendingStatus) pendingStatus.focus();
          else if (props.focusNotice && value.feedback) props.focusNotice();
        });
      }
    },
  );
  createEffect(mode, (_value, previous) => {
    if (previous !== undefined) {
      card.querySelector<HTMLButtonElement>(".otk-permission-actions button")
        ?.focus();
    }
  });
  onSettled(() => () => {
    active = false;
  });
  onSettled(() => props.opened?.(() => first));
  onSettled(() => props.measure?.(card));
  const answer = async (reply: PermissionReply["reply"]) => {
    if (pending() || !primary.permitted()) return;
    const input: PermissionReply = {
      requestID: props.request.id,
      sessionID: props.request.sessionID,
      reply,
      message: reply === "reject" ? message().trim() || undefined : undefined,
    };
    props.onBeforeReply();
    try {
      await props.onReply(input);
      if (active) props.onDirty(false);
    } catch (error) {
      if (response()?.state === "refused") return;
      props.onReplyFailure(error);
    }
  };
  const primary = createPrimaryAction<PermissionReply["reply"]>({
    label: () =>
      mode() === "always"
        ? "Confirm allow always"
        : mode() === "reject"
        ? "Reject request"
        : "Allow once",
    unavailable: () =>
      !active || props.held
        ? "Permission is no longer active"
        : props.connected === false
        ? "Reconnect to respond"
        : undefined,
    pending,
    pendingReason: "Sending response",
    run: answer,
  });
  const primaryState = bindPrimaryAction(primary);
  const ports = useCommandPorts();
  const hints = commandHints(ports);
  const once = ownedCommand(ports, {
    id: "permission.once",
    title: "Allow permission once",
    description: "Permission - grant only this request.",
    category: "Attention",
    enabled: () => !props.held && primaryState().available,
    run: () => primary.invoke("once"),
  });
  const always = ownedCommand(ports, {
    id: "permission.always",
    title: "Review future permission grant",
    description:
      "Future permission - review a rule that allows later matching requests.",
    category: "Attention",
    enabled: () => !props.held && !pending(),
    run: () => setMode("always"),
  });
  const reject = ownedCommand(ports, {
    id: "permission.reject",
    title: "Review permission rejection",
    description:
      "Permission rejection - review denying this request and optionally add a reason.",
    category: "Attention",
    enabled: () => !props.held && !pending(),
    run: () => setMode("reject"),
  });
  // Fixed widget keys, active only on this card's non-text controls in normal mode.
  const shortcuts = {
    once: { key: "1", run: once },
    always: { key: "2", run: always },
    reject: { key: "3", run: reject },
  };
  const focusedHint = (id: string, key: string) =>
    `${hints.tooltip(id)} (${hints.format(key)} when focused)`;
  const answerCommand = ownedCommand(ports, {
    id: "permission.answer",
    title: "Answer permission",
    description: "Permission - confirm the choice shown in review.",
    category: "Attention",
    arguments: { type: "string", enum: ["once", "always", "reject"] },
    enabled: () => !props.held && primaryState().available,
    run: (_ctx, reply: PermissionReply["reply"]) => primary.invoke(reply),
  });
  const close = ownedCommand(ports, {
    id: "permission.close",
    title: "Close permission confirmation",
    description:
      "Permission review - return to the pending request without granting or rejecting.",
    category: "Attention",
    run: () => mode() !== "normal" ? setMode("normal") : props.onDismiss?.(),
  });
  onSettled(() =>
    ports.keyboard?.layer(
      "permission.close",
      () => !props.held && card.contains(document.activeElement),
      20,
    )
  );
  return (
    <section
      class={["otk-permission-dock", { "is-held": props.held }]}
      data-reserved={props.reserved === undefined || mode() !== "normal"
        ? undefined
        : "true"}
      style={{
        "--permission-slot-block": props.reserved === undefined
          ? undefined
          : `${props.reserved}px`,
      }}
      inert={props.held}
      aria-hidden={props.held ? "true" : undefined}
      tabindex="-1"
      ref={(element) => {
        card = element;
      }}
      aria-label="Pending permission"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          void close();
          return;
        }
        if (
          event.target instanceof HTMLTextAreaElement ||
          event.target instanceof HTMLInputElement || pending() ||
          mode() !== "normal"
        ) return;
        const shortcut = Object.values(shortcuts).find((item) =>
          item.key === event.key
        );
        if (shortcut) {
          event.preventDefault();
          void shortcut.run();
        }
      }}
    >
      <Takeover
        request={props.request}
        notice={props.notice}
        fill={props.reserved !== undefined && mode() === "normal"}
        bodyLabel={props.reserved === undefined
          ? undefined
          : "Permission details"}
        responseFeedback={pending()
          ? feedbackPending
          : requestRefusal(response())}
        responseControl={(control) => pendingStatus = control}
        heading={() => ({
          entityKey: `session:${props.request.sessionID}`,
          title: props.request.detail.kind === "bash"
            ? "Run this command?"
            : "Allow this action?",
          detail: props.request.title,
          where: props.where ?? props.request.kind,
          childTitle: props.childTitle,
        })}
        actions={() => (
          <div class="otk-permission-actions">
            <PrimaryAction
              ref={(button) => first = button}
              state={primaryState()}
              // Rejection keeps its native form: the primary submits the
              // rejection message form; the form's submit handler answers.
              type={mode() === "reject" ? "submit" : "button"}
              form={mode() === "reject"
                ? `otk-reject-${props.request.id}`
                : undefined}
              onInvoke={() =>
                void answerCommand(
                  mode() === "always"
                    ? "always"
                    : mode() === "reject"
                    ? "reject"
                    : "once",
                )}
              class="otk-pill"
              tooltip={mode() === "normal"
                ? focusedHint(once.commandId, shortcuts.once.key)
                : hints.tooltip(answerCommand.commandId)}
              description={props.activity?.resume}
            />
            <Switch>
              <Match when={mode() === "normal"}>
                <button
                  type="button"
                  hidden={pending()}
                  onClick={() => void always()}
                  class="otk-pill"
                  {...tooltip(
                    focusedHint(always.commandId, shortcuts.always.key),
                  )}
                >
                  Always allow
                </button>
                <button
                  type="button"
                  hidden={pending()}
                  onClick={() => void reject()}
                  class="otk-pill"
                  {...tooltip(
                    focusedHint(reject.commandId, shortcuts.reject.key),
                  )}
                >
                  Reject
                </button>
                <input
                  class="otk-rejection-reason"
                  aria-label="Reason for rejecting (optional)"
                  placeholder="Reason for rejecting (optional)"
                  value={message()}
                  readonly={pending()}
                  onInput={(event) => {
                    props.onMessage(event.currentTarget.value);
                  }}
                />
              </Match>
              <Match when={mode() === "always"}>
                <button
                  type="button"
                  hidden={pending()}
                  {...tooltip(hints.tooltip(close.commandId))}
                  onClick={() => void close()}
                  class="otk-pill"
                >
                  Cancel
                </button>
              </Match>
              <Match when={mode() === "reject"}>
                <button
                  type="button"
                  hidden={pending()}
                  {...tooltip(hints.tooltip(close.commandId))}
                  onClick={() => void close()}
                  class="otk-pill"
                >
                  Cancel
                </button>
              </Match>
            </Switch>
            <RequestDismiss onDismiss={props.onDismiss} />
          </div>
        )}
      >
        <RequestAge value={props.activity?.lead ? props.activity : undefined} />
        <PermissionSummary
          request={props.request}
          server={props.server}
          focusHome={() => {
            if (card.isConnected) card.focus({ preventScroll: true });
            else props.focusNotice?.();
          }}
        />
        <Show when={mode() === "always"}>
          <div class="otk-permission-confirm">
            <p>Allow these patterns for future requests?</p>
            <ul>
              <For each={props.request.alwaysPatterns} keyed={false}>
                {(pattern) => <li>{pattern()}</li>}
              </For>
            </ul>
          </div>
        </Show>
        <Show when={mode() === "reject"}>
          <form
            id={`otk-reject-${props.request.id}`}
            class="otk-permission-reject"
            onSubmit={(event) => {
              event.preventDefault();
              void answerCommand("reject");
            }}
          >
            <label>
              Optional rejection message<ScrollRegion
                as="textarea"
                name="rejection"
                value={message()}
                onInput={(event) => {
                  const value = event.currentTarget.value;
                  props.onMessage(value);
                }}
              />
            </label>
          </form>
        </Show>
      </Takeover>
    </section>
  );
}
