// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

const ui = "packages/ui/components/";
const findings = (file: string, code: string) =>
  inspect(new Map([[`${ui}${file}.tsx`, code]])).filter((d) =>
    String(d.rule) === "S19"
  );

Deno.test("S19 rejects the 2.194 Steer conditions and the independent action availability", () => {
  const legacy = findings(
    "Prompt",
    `
    import { Show } from 'solid-js';
    import ActionButton from './ActionButton.tsx';
    const hint = () => props.deliveryHint?.()?.steer;
    const steer = { availability: () => primary.verdict('steer').available && hint() };
    export const Footer = () => <div class="otk-prompt-steer-slot">
      <Show when={editable() && props.value.mode === 'normal' && primaryState().available && hint()}>
        <ActionButton action={steer}>Steer</ActionButton>
      </Show>
    </div>;
  `,
  );
  assertEquals(legacy.length > 0, true);
  assertEquals(verdict(legacy, "report"), 1);
});

const prompt = (visible: string, availability = "delivery()!.steer") => `
  import { createComposerAction as composer } from '@otk/client';
  import { bindPrimaryAction as bind } from '../state/primary-action.ts';
  import { createMemo as memo, Show as When } from 'solid-js';
  import Button from './ActionButton.tsx';
  export function Prompt(props) {
    const primary = composer({ facts, delivery: props.deliveryVerdict });
    const state = memo(bind(primary));
    const delivery = () => state().delivery;
    return <div class="otk-prompt-steer-slot">
      <When when={${visible}}>
        <Button action={{ availability: () => ${availability}, run: forward }}
          tooltip={delivery()?.steer.tooltip}>{delivery()?.steer.label}</Button>
      </When>
    </div>;
  }
`;

Deno.test("S19 accepts direct bindings, not a conjunction, forged enablement or another verdict", () => {
  assertEquals(findings("Prompt", prompt("delivery()?.steer.visible")), []);
  for (
    const code of [
      prompt("delivery()?.steer.visible && editable()"),
      prompt("(other as DeliveryVerdict).steer.visible"),
      prompt("delivery()?.steer.visible", "other.steer"),
      prompt("delivery()?.steer.visible").replace(
        "props.deliveryVerdict",
        "other.deliveryVerdict",
      ),
    ]
  ) {
    assertEquals(findings("Prompt", code).length > 0, true);
  }
});

Deno.test("S19 rejects local provenance filtering and an independently placed page error", () => {
  const legacy = findings(
    "SessionView",
    `
    import ErrorView from './SessionError.tsx';
    import PaneState from './PaneState.tsx';
    const diagnostics = () => props.diagnostics.observations.filter(o => !delivery.ownsFailure(o.failure.diagnosticID));
    const pageError = () => props.error && !gaps().some(gap => gap.failure === props.error);
    export const View = () => <>
      <ErrorView state={diagnostics()} />
      <Show when={pageError()}><PaneState feedback={{ kind: 'info', text: 'Messages unavailable' }} /></Show>
    </>;
  `,
  );
  assertEquals(legacy.length >= 2, true);
  assertEquals(verdict(legacy, "report"), 1);
  assertEquals(
    findings(
      "SessionView",
      `
    import ErrorView from './SessionError.tsx';
    import Prompt from './Prompt.tsx';
    import PaneState from './PaneState.tsx';
    import { Show as When } from 'solid-js';
    export function View(props) {
      const read = () => props.presentation.failures();
      return <>
        <ErrorView record={read().sessionRecord} onReveal={reveal} />
        <When when={read().earlierPage}>{value => <PaneState feedback={value()} />}</When>
        <Wrapper>{() => <Prompt progress={() => read().composerProgress} />}</Wrapper>
      </>;
    }
  `,
    ),
    [],
  );
  assertEquals(
    findings(
      "SessionError",
      `
    import * as client from '@otk/client';
    const put = client.placeFailure;
    export const ErrorView = (props) => <div>{put(props.failure, 'session')}</div>;
  `,
    ).length > 0,
    true,
  );
});
