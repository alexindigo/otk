// SPDX-License-Identifier: LGPL-3.0-only
import type { ActivityParameter, FailureTarget, Part } from "@otk/protocol";
import {
  errorFeedback,
  GENERIC_FAILURE_REASON,
  presentFailure,
} from "@otk/client";
import { For, Show } from "solid-js";
import {
  type SessionPorts,
  useOptionalSessionPorts,
} from "../../registries/session.tsx";
import { scopedEntityFacts } from "../../entity-facts.ts";
import Clock from "../Clock.tsx";
import EntityPill from "../EntityPill.tsx";
import { unknownPartFailure } from "./unknown-part.ts";
import "./RecordDetails.css" with { type: "text" };

export function recordFailure(
  part: Part,
  identity: FailureTarget,
  session?: SessionPorts,
) {
  const value = unknownPartFailure(part, identity);
  const activity = part.kind === "external" ? part.activity : undefined;
  return value
    ? presentFailure(value, {
      surface: "record",
      view: identity,
      modelCatalog: session?.modelCatalog?.state.value,
      executionName: session?.failureExecutionName?.(),
    }).failure
    : activity?.tone === "error"
    ? errorFeedback(activity.detail || GENERIC_FAILURE_REASON, {
      actionLabel: activity.title,
      target: identity,
    }, part)?.failure
    : undefined;
}

export function RecordedAt(props: { time: number }) {
  return (
    <Clock
      at={props.time}
      precise
      class="otk-native-value"
      data-record-time=""
    />
  );
}

export function RecordDetails(
  props: { time?: number; parameters?: ActivityParameter[] },
) {
  const session = useOptionalSessionPorts();
  return (
    <>
      <dl
        class="otk-native-parameters"
        hidden={props.time === undefined && !props.parameters?.length}
      >
        <Show when={props.time !== undefined}>
          <dt>Recorded at</dt>
          <dd>
            <RecordedAt time={props.time!} />
          </dd>
        </Show>
        <For each={props.parameters} keyed={(parameter) => parameter.key}>
          {(parameter) => {
            const entity = () => parameter().entity ?? parameter().child;
            return (
              <>
                <dt>{parameter().label}</dt>
                <dd>
                  <Show
                    when={entity()}
                    fallback={
                      <span class="otk-native-value">{parameter().value}</span>
                    }
                  >
                    {(ref) => (
                      <EntityPill
                        label={ref().label}
                        facts={scopedEntityFacts(session, ref())}
                      />
                    )}
                  </Show>
                </dd>
              </>
            );
          }}
        </For>
      </dl>
    </>
  );
}
