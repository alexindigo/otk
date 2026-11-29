// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ConnectionInput,
  type NoteAction,
  observeTime,
  remaining,
  type ServerCardCheck,
} from "@otk/client";
import {
  createMemo,
  createSignal,
  type Element,
  onSettled,
  Show,
} from "solid-js";
import { ReloadIcon } from "./ChromeIcons.tsx";
import ConnectionLight from "./ConnectionLight.tsx";
import { ControlIcon } from "./ControlValue.tsx";
import DotRail from "./DotRail.tsx";
import TimeText from "./TimeText.tsx";
import PrimaryAction from "./PrimaryAction.tsx";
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

export default function ServerCheck(props: {
  titleId: string;
  title: string;
  check: ServerCardCheck;
  note: string;
  connection?: ConnectionInput;
  action: NoteAction;
  onAction(): void;
  close(): Element;
}): Element {
  const back = () => props.check.kind === "back";
  const checking = () => props.check.kind === "checking";
  const updated = () => props.check.kind === "updated";
  const reloadReady = () => back() || updated();
  const status = () => {
    const check = props.check;
    switch (check.kind) {
      case "updated":
        return check.reason === "assets"
          ? "Reload when you're ready"
          : "Reload to continue";
      case "back":
        return "Reachable again";
      case "checking":
        return "Checking now...";
      case "waiting":
        return "Waiting for next check";
    }
  };
  const waiting = createMemo(() => {
    const check = props.check;
    if (check.kind !== "waiting") return;
    return {
      at: check.nextCheckAt,
      totalMs: check.waitMs,
      elapsedMs: Math.min(
        check.waitMs,
        Math.max(0, Date.now() - (check.nextCheckAt - check.waitMs)),
      ),
    };
  });
  const count = () => {
    const check = props.check;
    if (check.kind === "updated") return;
    const { attempts } = check;
    return back()
      ? attempts ? `Answered check ${attempts}` : "Connection restored"
      : checking()
      ? `Check ${attempts}`
      : attempts === 1
      ? "Checked once"
      : `Checked ${attempts} times`;
  };
  return (
    <div class="otk-server-check" data-check={props.check.kind}>
      <div class="otk-server-check-head">
        <ControlIcon>
          <ConnectionLight connection={props.connection} />
        </ControlIcon>
        <h3 class="otk-control-label" id={props.titleId}>{props.title}</h3>
        {props.close()}
      </div>
      <div class="otk-server-check-screen">
        <DotRail
          variant="check"
          state={checking() || back() ? "running" : "idle"}
          sweep={back()}
          charge={waiting()}
        />
        <p
          class="otk-server-check-readout"
          role="status"
          aria-label={`${props.title}. ${status()}`}
        >
          <span class="otk-control-label">
            <Show
              when={waiting()}
              fallback={status()}
            >
              {(value) => <Countdown at={value().at} />}
            </Show>
          </span>
          <span class="otk-control-label">{count()}</span>
        </p>
      </div>
      <div class="otk-server-check-foot">
        <span class="otk-control-label" title={props.note}>{props.note}</span>
        <PrimaryAction
          class={reloadReady()
            ? "otk-server-check-action otk-primary"
            : "otk-server-check-action"}
          state={{
            label: props.action.label,
            visible: true,
            available: !checking(),
            pending: checking(),
          }}
          tooltip={props.action.description}
          onInvoke={props.onAction}
        >
          <Show when={reloadReady()}>
            <ReloadIcon />
          </Show>
          <span class="otk-control-label">{props.action.label}</span>
        </PrimaryAction>
      </div>
    </div>
  );
}
