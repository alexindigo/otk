// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ActionControl,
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
import { useReloadPending } from "../state/reload.tsx";
import ActionSlot from "./ActionSlot.tsx";
import ConnectionLight from "./ConnectionLight.tsx";
import ServerIdentity from "./ServerIdentity.tsx";
import DotRail from "./DotRail.tsx";
import ServerReloadAction from "./ServerReloadAction.tsx";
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
  onAction(): Promise<void>;
  close(): Element;
}): Element {
  const reloadPending = useReloadPending();
  // Note delivery owns invocation, staleness and error reporting.
  const action: ActionControl = {
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    async run() {
      await props.onAction();
      return { kind: "shown" };
    },
  };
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
  const lamp = () => {
    const connection = leading();
    return connection && <ConnectionLight connection={connection} />;
  };
  let button: HTMLElement | undefined;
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
      <ServerIdentity
        layout="subgrid"
        heading="h3"
        class="otk-server-check-head"
        labelClass="otk-control-label"
        label={props.title}
        labelId={props.titleId}
        leading={lamp()}
        actions={props.close()}
      />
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
          <ServerReloadAction
            ref={(element) => button = element}
            kind={reload() ? "reload" : "check"}
            face="label"
            pending={reload() ? reloadPending() : !!pending()}
            label={props.action.label}
            class="otk-server-check-action"
            action={action}
          />
        </ActionSlot>
      </div>
    </div>
  );
}
