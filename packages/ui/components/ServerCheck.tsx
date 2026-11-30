// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ConnectionInput,
  type NoteAction,
  observeTime,
  remaining,
  type ServerCheck as Check,
  type ServerNotice,
} from "@otk/client";
import {
  createEffect,
  createSignal,
  type Element,
  onSettled,
  Show,
} from "solid-js";
import { focusControl } from "../keyboard/focus.ts";
import ActionSlot from "./ActionSlot.tsx";
import { ReloadIcon } from "./ChromeIcons.tsx";
import ConnectionLight from "./ConnectionLight.tsx";
import { ControlIcon } from "./ControlValue.tsx";
import DotRail from "./DotRail.tsx";
import PrimaryAction from "./PrimaryAction.tsx";
import TimeText from "./TimeText.tsx";
import "./ServerCheck.css" with { type: "text" };

function Countdown(props: { at: number }): Element {
  const [now, setNow] = createSignal(Date.now());
  onSettled(() => observeTime(250, setNow));
  return (
    <span aria-live="off">
      Next check in <TimeText time={remaining(props.at - now(), "second")} />
    </span>
  );
}

function ReachabilityReadout(props: { check: Check }): Element {
  const waiting = () =>
    props.check.kind === "waiting" ? props.check : undefined;
  const count = () => {
    const check = props.check;
    if (check.kind === "waiting") {
      return check.attempts === 1
        ? "Checked once"
        : `Checked ${check.attempts} times`;
    }
    if (check.kind === "back" && check.attempts > 0) {
      return `Answered check ${check.attempts}`;
    }
  };
  return (
    <div class="otk-server-check-screen" aria-live="polite">
      <DotRail variant="check" check={props.check} />
      <Show when={waiting() || count()}>
        <p class="otk-server-check-readout">
          <Show when={waiting()}>
            {(value) => <Countdown at={value().nextCheckAt} />}
          </Show>
          <Show when={count()}>
            {(text) => <span class="otk-server-check-count">{text()}</span>}
          </Show>
        </p>
      </Show>
    </div>
  );
}

export default function ServerCheck(props: {
  titleId: string;
  title: string;
  notice: ServerNotice;
  connection?: ConnectionInput;
  action: NoteAction;
  onAction(): void;
  close(): Element;
}): Element {
  const check = () =>
    props.notice.kind === "reachability" ? props.notice.check : undefined;
  const required = () =>
    props.notice.kind === "update" && props.notice.reload === "required";
  const pending = () => {
    const fact = check();
    return fact?.kind === "checking" ? fact : undefined;
  };
  const reload = () =>
    props.notice.kind === "update" || check()?.kind === "back";
  const leading = () => check() && props.connection;
  let button: HTMLButtonElement | undefined;
  let status: { focus(): void } | undefined;
  createEffect(pending, (checking) => {
    if (checking && document.activeElement === button) {
      onSettled(() => status?.focus());
    }
  });
  return (
    <div
      class={["otk-server-check", { "has-leading": !!leading() }]}
      data-check={check()?.kind ?? "updated"}
    >
      <div class="otk-server-check-head">
        <Show when={leading()}>
          {(connection) => (
            <ControlIcon>
              <ConnectionLight connection={connection()} />
            </ControlIcon>
          )}
        </Show>
        <h3 class="otk-control-label" id={props.titleId}>{props.title}</h3>
        {props.close()}
      </div>
      <Show when={check()}>
        {(fact) => <ReachabilityReadout check={fact()} />}
      </Show>
      <Show when={required()}>
        <p class="otk-server-check-meaning otk-control-label">
          This page can't reconnect yet.
        </p>
      </Show>
      <div
        class={[
          "otk-server-check-foot",
          { "otk-server-check-update-foot": props.notice.kind === "update" },
        ]}
      >
        <Show when={props.notice.protection.text}>
          {(text) => (
            <span class="otk-control-label" title={text()}>{text()}</span>
          )}
        </Show>
        <ActionSlot
          align="end"
          pending={!!pending()}
          pendingLabel={pending()
            ? `Checking (attempt ${pending()!.attempts})...`
            : ""}
          control={(port) => status = port}
          focusAction={() => {
            if (button?.isConnected) focusControl(button);
          }}
        >
          <PrimaryAction
            ref={(element) => button = element}
            class={reload()
              ? "otk-server-check-action otk-primary"
              : "otk-server-check-action"}
            state={{
              label: props.action.label,
              visible: true,
              available: !pending(),
              pending: !!pending(),
            }}
            onInvoke={props.onAction}
          >
            <Show when={reload()}>
              <ReloadIcon />
            </Show>
            <span class="otk-control-label">{props.action.label}</span>
          </PrimaryAction>
        </ActionSlot>
      </div>
    </div>
  );
}
