// SPDX-License-Identifier: LGPL-3.0-only
import "./EntityPill.css" with { type: "text" };
import Clock from "./Clock.tsx";
import { createEffect, createMemo, Show } from "solid-js";
import {
  type ActionControl,
  type EntityFacts,
  entityLabel,
  entityPillLabel,
  entityTimeValue,
  formatAssistantModelLabel,
  hashFor,
  helperPreview,
  lamp,
  lampRunning,
  OPEN_HELPER,
  type SessionReference,
} from "@otk/client";
import { entityKey } from "@otk/protocol";
import TimeValue from "./TimeValue.tsx";
import Popover from "./surface/Popover.tsx";
import StatusLight from "./StatusLight.tsx";
import { useCommandPorts } from "../keyboard/context.tsx";
import ActionButton from "./ActionButton.tsx";
import { sessionOpenControl, sessionSelectionControl } from "./session-open.ts";

/** Data-only shared preview. No session lookup or cross-scope fallback. */
export default function EntityPill(
  props:
    | {
      label: string;
      facts: EntityFacts;
      open?: ActionControl;
      onOpenChild?(id: string): void;
      helper?: boolean;
      retainSession?(id: string): () => void;
      reference?: never;
      onFailure?: never;
    }
    | {
      reference: SessionReference;
      onFailure?(cause: unknown): void;
      label?: never;
      facts?: never;
      open?: never;
      onOpenChild?: never;
      helper?: never;
      retainSession?: never;
    },
): import("solid-js").Element {
  const { commands } = useCommandPorts();
  const helper = createMemo(() =>
    props.helper && props.facts ? helperPreview(props.facts.session) : undefined
  );
  const title = () =>
    props.reference
      ? props.reference.label
      : props.helper
      ? OPEN_HELPER
      : props.label;
  const helperID = () => props.helper ? props.facts?.session.id : undefined;
  createEffect(helperID, (id) => id ? props.retainSession?.(id) : undefined);
  const target = () => props.reference?.target;
  const href = () => {
    const selection = target();
    return selection && hashFor(selection);
  };
  const open = createMemo(() =>
    props.open ??
      (props.facts?.session.id
        ? sessionOpenControl(
          commands,
          props.facts.session.id,
          props.facts.session.title ?? title(),
          props.onOpenChild,
        )
        : undefined)
  );
  const work = () => props.facts?.reply ?? props.facts?.tool;
  const activate = () => {
    const selection = target();
    if (selection) {
      void sessionSelectionControl(commands, selection, title()).run().then(
        (result) => {
          if (result.kind === "failed") props.onFailure?.(result.feedback);
        },
      );
    }
  };
  const sessionEntity = () => {
    const store = props.facts?.session.entities;
    const id = props.facts?.session.id;
    return store && !store.isStale && id
      ? store.get(entityKey("session", id))
      : undefined;
  };
  const state = () =>
    lamp(
      props.facts?.session.entities,
      props.facts?.session.id
        ? entityKey("session", props.facts.session.id)
        : undefined,
    );
  const running = () =>
    lampRunning(
      props.facts?.session.entities,
      props.facts?.session.id
        ? entityKey("session", props.facts.session.id)
        : undefined,
    );
  const helperHref = (id: string) =>
    hashFor({
      sidecarId: commands.context().sidecar ?? "local",
      sessionID: id,
    });
  const pillLabel = () => entityPillLabel(title());
  return (
    <Show when={pillLabel()}>
      {(visibleLabel) => (
        <Popover
          tooltip={props.helper
            ? "Opens the helper's session."
            : props.reference
            ? target()
              ? "Session reference - open the referenced conversation."
              : "Session reference - no conversation context to open it from."
            : `${visibleLabel()} details - pin this preview open.`}
          label={props.reference ? visibleLabel() : `${visibleLabel()} details`}
          triggerLabel={helper()?.label}
          class={props.reference
            ? "otk-entity otk-entity-reference"
            : "otk-entity"}
          triggerClass="otk-entity-pill otk-pill-surface"
          trigger={
            <>
              <Show when={props.reference?.known && target()}>
                {(selection) => {
                  const refKey = () =>
                    entityKey("session", selection().sessionID);
                  const refEntity = () => {
                    const store = props.reference?.entities;
                    return store && !store.isStale
                      ? store.get(refKey())
                      : undefined;
                  };
                  return (
                    <span class="otk-entity-lamp">
                      <StatusLight
                        state={lamp(
                          props.reference?.entities,
                          refKey(),
                        )}
                        running={lampRunning(
                          props.reference?.entities,
                          refKey(),
                        )}
                        dependencies={refEntity()?.dependencies}
                        unsentDrafts={refEntity()?.unsentDrafts}
                        small
                      />
                    </span>
                  );
                }}
              </Show>
              <span class="otk-control-label">{visibleLabel()}</span>
            </>
          }
          title={props.helper ? "Helper session" : visibleLabel()}
          size={props.helper ? undefined : "content"}
          place={props.helper ? "row" : undefined}
          preview
          pinOnClick={!target()}
          href={href()}
          onActivate={target() && activate}
          panelRole={props.reference ? "tooltip" : undefined}
          copySource={props.reference?.sourceID}
        >
          <Show when={props.reference}>
            {(reference) => (
              <span>
                {reference().known
                  ? reference().sourceID
                  : "Session details are not available yet."}
              </span>
            )}
          </Show>
          <Show when={props.facts}>
            {(facts) => (
              <>
                <dl class="otk-entity-facts">
                  <dt>Agent</dt>
                  <dd>{helper()?.agent ?? visibleLabel()}</dd>
                  <Show when={formatAssistantModelLabel(facts().model)}>
                    {(modelLabel) => (
                      <>
                        <dt>Model</dt>
                        <dd>{modelLabel()}</dd>
                      </>
                    )}
                  </Show>
                  <Show when={work()}>
                    {(value) => (
                      <>
                        <dt>{facts().reply ? "This reply" : "This tool"}</dt>
                        <dd>
                          <TimeValue
                            value={entityTimeValue(
                              value().working,
                              facts().reply?.explanation,
                            )}
                          />
                        </dd>
                        <Show when={value().completed.known}>
                          {
                            <>
                              <dt>Completed</dt>
                              <dd>
                                <Clock at={value().completed.value!} />
                              </dd>
                            </>
                          }
                        </Show>
                      </>
                    )}
                  </Show>
                  <Show when={facts().session.id}>
                    {(id) => (
                      <>
                        <dt>Session</dt>
                        <dd>
                          <Show
                            when={helper()}
                            fallback={facts().session.title ?? id()}
                          >
                            {(value) => (
                              <Show
                                when={value().title ? open() : undefined}
                                fallback="Not loaded yet"
                              >
                                {(action) => (
                                  <ActionButton
                                    action={action()}
                                    href={helperHref(id())}
                                    class="otk-control-label"
                                    title={value().title}
                                  >
                                    {value().title}
                                  </ActionButton>
                                )}
                              </Show>
                            )}
                          </Show>
                        </dd>
                      </>
                    )}
                  </Show>
                  <Show when={facts().session.id}>
                    {(id) => (
                      <>
                        <dt>Session now</dt>
                        <dd class="otk-entity-status">
                          <Show when={!props.helper}>
                            <StatusLight
                              state={state()}
                              running={running()}
                              dependencies={sessionEntity()?.dependencies}
                              unsentDrafts={sessionEntity()?.unsentDrafts}
                              small
                            />
                          </Show>
                          {helper()?.status ??
                            entityLabel(
                              facts().session.entities,
                              entityKey("session", id()),
                            )}
                        </dd>
                      </>
                    )}
                  </Show>
                </dl>
                <Show when={open()}>
                  {(action) => (
                    <ActionButton action={action()} class="otk-pill">
                      Open
                    </ActionButton>
                  )}
                </Show>
              </>
            )}
          </Show>
        </Popover>
      )}
    </Show>
  );
}
