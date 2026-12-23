// SPDX-License-Identifier: LGPL-3.0-only
import { lamp, lampRunning, oldestPermission, requestIdle } from "@otk/client";
import { createMemo, createSignal, For } from "solid-js";
import QuestionDock from "../components/QuestionDock.tsx";
import StatusLight from "../components/StatusLight.tsx";
import PermissionDock from "../components/PermissionDock.tsx";
import {
  createTakeoverSlot,
  measureTakeoverSlot,
} from "../components/takeover-slot.ts";
import { useCommandPorts, useOperationReporter } from "../keyboard/context.tsx";
import { type SessionPorts, useSessionPorts } from "../registries/session.tsx";
import type {
  SurfaceRegistry,
  TakeoverDefinition,
  TakeoverPorts,
} from "../registries/shell.ts";
import {
  bindPermissionDock,
  bindQuestionDock,
} from "./request-dock-bindings.ts";

export function registerQuestionTakeover(
  registry: SurfaceRegistry<TakeoverDefinition>,
): void {
  registry.register({
    id: "questions",
    capability: "questions",
    placement: "inline",
    component: QuestionTakeover,
    active: (session) => session.questions().length > 0,
  });
}

/** The live transcript mounts this binding through the capability registry. */
function QuestionTakeover(props: TakeoverPorts = {}) {
  const session = useSessionPorts(), { commands } = useCommandPorts();
  return (
    <For
      each={session.questions().slice(0, 1)}
      keyed={(request) => request.id}
    >
      {(request) => {
        const inputs = bindQuestionDock(request, session);
        const entityKey = () => `session:${request().sessionID}`;
        return (
          <QuestionDock
            {...inputs}
            notice={props.notice}
            focusNotice={props.focusNotice}
            opened={props.opened}
            request={request()}
            locationLight={
              <StatusLight
                state={lamp(session.entities?.(), entityKey())}
                running={lampRunning(session.entities?.(), entityKey())}
                small
              />
            }
            where={session.location?.(request().sessionID) ??
              session.entry(request().sessionID)?.title}
            childTitle={request().sessionID !== session.sessionID()
              ? session.entry(request().sessionID)?.title
              : undefined}
            onDirty={(value, input) => session.dirty("questions", value, input)}
            onDismiss={session.requests &&
              (() => session.requests!.dismiss("question", request().id))}
            onReply={(requestID, answers) =>
              session.replyQuestion?.({ requestID, answers }) ??
                commands.run("question.reply", {
                  requestID,
                  ...(answers ? { answers } : {}),
                })}
          />
        );
      }}
    </For>
  );
}

export function registerPermissionTakeover(
  registry: SurfaceRegistry<TakeoverDefinition>,
): void {
  registry.register({
    id: "permissions",
    capability: "permissions",
    component: PermissionTakeover,
    active: (session) => {
      const { request, held } = permissionForTakeover(session);
      return !!(request || held);
    },
  });
}

function permissionForTakeover(session: SessionPorts): ReturnType<
  NonNullable<SessionPorts["permissionDock"]>
> {
  if (session.permissionDock) return session.permissionDock();
  const request = oldestPermission(
    session.permissions().filter((request) =>
      session.permissionVisible?.(request) ?? true
    ),
    session.sessionID(),
    session.entry,
  );
  return { request };
}

function PermissionTakeover(props: TakeoverPorts = {}) {
  const session = useSessionPorts(), { commands } = useCommandPorts();
  const report = useOperationReporter();
  const dock = createMemo(() => permissionForTakeover(session));
  const card = () => dock().request ?? dock().held;
  const slot = createTakeoverSlot();
  const [measurement, recordMeasurement] = createSignal(0);
  const reserved = createMemo(() => {
    measurement();
    return slot.extent(card()?.id);
  });
  return (
    <For
      each={card() ? [card()!] : []}
      keyed={(request) => request.id}
    >
      {(request) => {
        const inputs = bindPermissionDock(request(), session, report);
        return (
          <PermissionDock
            {...inputs}
            notice={props.notice}
            focusNotice={props.focusNotice}
            opened={props.opened}
            request={request()}
            held={!dock().request && dock().held?.id === request().id}
            reserved={reserved()}
            measure={(element) =>
              measureTakeoverSlot(slot, request().id, element, () =>
                recordMeasurement((version) => version + 1))}
            activity={requestIdle(
              session.entry(request().sessionID)?.timeUpdated,
              Date.now(),
            )}
            where={`${request().kind} in ${
              session.location?.(request().sessionID) ??
                session.entry(request().sessionID)?.title ?? request().sessionID
            }`}
            childTitle={request().sessionID !== session.sessionID()
              ? session.entry(request().sessionID)?.title || request().sessionID
              : undefined}
            onDirty={(value, input) =>
              session.dirty("permissions", value, input)}
            onDismiss={session.requests && (() => {
              if (dock().request?.id === request().id) {
                session.requests!.dismiss("permission", request().id);
              }
            })}
            onReply={(input) =>
              dock().request?.id === input.requestID
                ? session.replyPermission?.(input) ??
                  commands.run("permission.reply", input)
                : Promise.resolve()}
          />
        );
      }}
    </For>
  );
}
