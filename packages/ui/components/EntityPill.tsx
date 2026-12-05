// SPDX-License-Identifier: LGPL-3.0-only
import "./EntityPill.css" with { type: "text" };
import Clock from "./Clock.tsx";
import { createMemo, Show } from "solid-js";
import {
  type ActionControl,
  type EntityFacts,
  entityTimeValue,
  hashFor,
  label,
  lamp,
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
    },
): import("solid-js").Element {
  const { commands } = useCommandPorts();
  const title = () => props.reference ? props.reference.label : props.label;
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
  const state = () =>
    lamp(
      props.facts?.session.entities,
      props.facts?.session.id
        ? entityKey("session", props.facts.session.id)
        : undefined,
    );
  return (
    <Popover
      tooltip={props.reference
        ? target()
          ? "Session reference - open the referenced conversation."
          : "Session reference - no conversation context to open it from."
        : `${title()} details - pin this preview open.`}
      label={props.reference ? title() : `${title()} details`}
      class={props.reference ? "otk-entity otk-entity-reference" : "otk-entity"}
      triggerClass="otk-entity-pill otk-pill-surface"
      trigger={
        <>
          <Show when={props.reference?.known && target()}>
            {(selection) => (
              <span class="otk-entity-lamp">
                <StatusLight
                  state={lamp(
                    props.reference?.entities,
                    entityKey("session", selection().sessionID),
                  )}
                  small
                />
              </span>
            )}
          </Show>
          <span class="otk-control-label">{title()}</span>
        </>
      }
      title={title()}
      size="content"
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
              <dd>{title()}</dd>
              <Show when={facts().model}>
                {(model) => (
                  <>
                    <dt>Model</dt>
                    <dd>{model().provider} / {model().model}</dd>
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
                    <dd>{facts().session.title ?? id()}</dd>
                  </>
                )}
              </Show>
              <Show when={facts().session.id}>
                {(_id) => (
                  <>
                    <dt>Session now</dt>
                    <dd class="otk-entity-status">
                      <StatusLight state={state()} small />
                      {label(state())}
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
  );
}
