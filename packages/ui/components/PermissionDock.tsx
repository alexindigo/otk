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
import type {
  PermissionOption,
  PermissionReply,
  PermissionRequest,
} from "@otk/protocol";
import { ownedCommand, useCommandPorts } from "../keyboard/context.tsx";
import RequestDismiss from "./RequestDismiss.tsx";
import { bindDirtyInput } from "../state/dirty-input.ts";
import PermissionSummary from "./PermissionSummary.tsx";
import { permissionMode, permissionPrimaryLabel } from "./permission-option.ts";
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
  const [reviewId, setReviewId] = createSignal<string>();
  const options = () => props.request.options;
  const review = () => options().find((option) => option.id === reviewId());
  const mode = () => permissionMode(review());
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
  async function answer(optionId: string) {
    const option = options().find((option) => option.id === optionId);
    if (!option || pending() || !primary.permitted()) return;
    const input: PermissionReply = {
      requestID: props.request.id,
      sessionID: props.request.sessionID,
      optionId,
      message: permissionMode(option) === "reject"
        ? message().trim() || undefined
        : undefined,
    };
    props.onBeforeReply();
    try {
      await props.onReply(input);
      if (active) props.onDirty(false);
    } catch (error) {
      if (response()?.state === "refused") return;
      props.onReplyFailure(error);
    }
  }
  const primary = createPrimaryAction<string>({
    label: () => permissionPrimaryLabel(options()[0], review()),
    unavailable: () =>
      !active || props.held || !options().length
        ? "Permission is no longer active"
        : props.connected === false
        ? "Reconnect to respond"
        : undefined,
    pending,
    pendingReason: "Sending response",
    run: answer,
  });
  const primaryState = bindPrimaryAction(primary);
  function firstOf(kind: PermissionOption["kind"]) {
    return options().find((option) => option.kind === kind);
  }
  function choose(option: PermissionOption | undefined) {
    if (!option || pending() || props.held) return;
    if (permissionMode(option) !== "normal") setReviewId(option.id);
    else return primary.invoke(option.id);
  }
  function confirm() {
    const option = review();
    return option && primary.invoke(option.id);
  }
  const ports = useCommandPorts();
  const hints = commandHints(ports);
  const once = ownedCommand(ports, {
    id: "permission.once",
    title: "Allow permission once",
    description: "Permission - grant only this request.",
    category: "Attention",
    enabled: () =>
      !props.held && primaryState().available && !!firstOf("allow_once"),
    run: () => choose(firstOf("allow_once")),
  });
  const always = ownedCommand(ports, {
    id: "permission.always",
    title: "Review future permission grant",
    description:
      "Future permission - review a rule that allows later matching requests.",
    category: "Attention",
    enabled: () => !props.held && !pending() && !!firstOf("allow_always"),
    run: () => choose(firstOf("allow_always")),
  });
  const reject = ownedCommand(ports, {
    id: "permission.reject",
    title: "Review permission rejection",
    description:
      "Permission rejection - review denying this request and optionally add a reason.",
    category: "Attention",
    enabled: () => !props.held && !pending() && !!firstOf("reject_once"),
    run: () => choose(firstOf("reject_once")),
  });
  // Fixed widget keys, active only on this card's non-text controls in normal mode.
  const shortcuts = {
    once: { key: "1", run: once },
    always: { key: "2", run: always },
    reject: { key: "3", run: reject },
  };
  const focusedHint = (id: string, key: string) =>
    `${hints.tooltip(id)} (${hints.format(key)} when focused)`;
  function optionHint(option: PermissionOption | undefined) {
    if (!option || firstOf(option.kind)?.id !== option.id) return;
    const shortcut = option.kind === "allow_once"
      ? shortcuts.once
      : option.kind === "allow_always"
      ? shortcuts.always
      : option.kind === "reject_once"
      ? shortcuts.reject
      : undefined;
    return shortcut && focusedHint(shortcut.run.commandId, shortcut.key);
  }
  const answerCommand = ownedCommand(ports, {
    id: "permission.answer",
    title: "Answer permission",
    description: "Permission - confirm the choice shown in review.",
    category: "Attention",
    enabled: () => !props.held && primaryState().available && !!review(),
    run: confirm,
  });
  const close = ownedCommand(ports, {
    id: "permission.close",
    title: "Close permission confirmation",
    description:
      "Permission review - return to the pending request without granting or rejecting.",
    category: "Attention",
    run: () => review() ? setReviewId(undefined) : props.onDismiss?.(),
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
                void (review() ? answerCommand() : choose(options()[0]))}
              class="otk-pill"
              tooltip={mode() === "normal"
                ? optionHint(options()[0])
                : hints.tooltip(answerCommand.commandId)}
              description={props.activity?.resume}
            />
            <Switch>
              <Match when={mode() === "normal"}>
                <For each={options().slice(1)} keyed={false}>
                  {(option) => (
                    <Show
                      when={permissionMode(option()) === "normal"}
                      fallback={
                        <button
                          type="button"
                          hidden={pending()}
                          onClick={() => void choose(option())}
                          class="otk-pill"
                          {...tooltip(optionHint(option()))}
                        >
                          {option().label}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        hidden={pending()}
                        onClick={() => void primary.invoke(option().id)}
                        class="otk-pill"
                        {...tooltip(optionHint(option()))}
                      >
                        {option().label}
                      </button>
                    </Show>
                  )}
                </For>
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
              void answerCommand();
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
