// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect } from "./state-lint.ts";

const diagnostics = (text: string) =>
  inspect(new Map([["packages/ui/features/provider-settings.tsx", text]]))
    .filter((finding) => finding.rule === "S8")
    .map((finding) => finding.operation);

Deno.test("S8 rejects the provider Retry feedback override and inline operation failures", () => {
  assertEquals(
    diagnostics(`
import Retry from '../components/ActionButton.tsx';
import { ownedAction as own } from '../keyboard/context.tsx';
import type { Feedback, ProviderControls as Controls } from '@otk/client';
function Settings(props: { controls: Controls }, commands: any) {
  const list = props.controls.list({});
  const read = () => list.state.error as Feedback;
  const attrs = { feedback: read() };
  const refresh = own("providers.refresh", () => list.refresh());
  const control = commands.control(refresh.commandId);
  return <><FeedbackStatus {...attrs} />
    <Retry action={control} onFeedback={() => {/* The provider list owns its refresh result. */}} />
  </>;
}`),
    ["JSX spread", "onFeedback"],
  );
});

Deno.test("S8 permits neutral provider status, field validation and Retry using default reporting", () => {
  assertEquals(
    diagnostics(`
import Retry from '../components/ActionButton.tsx';
import { ownedAction as own } from '../keyboard/context.tsx';
import type { ProviderControls as Controls } from '@otk/client';
function Settings(props: { controls: Controls }, commands: any) {
  const list = props.controls.list({});
  const refresh = own("providers.refresh", () => list.refresh());
  const control = commands.control(refresh.commandId);
  return <><FeedbackStatus feedback={{kind: 'pending', text: 'Loading providers...'}} />
    <span>{list.state.tag === 'failed' ? 'Unavailable' : ''}</span>
    <FeedbackStatus validation="Enter a provider key" /><Retry action={control} />
  </>;
}`),
    [],
  );
});
