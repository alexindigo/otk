// SPDX-License-Identifier: LGPL-3.0-only
import { randomUUID } from "node:crypto";
import type { TestLease } from "../../support/fixture-control.ts";
import { test } from "./evidence.ts";
import { Controller, type Profile } from "./protocol.ts";
import { preparedRenderProbe as prepareRenderProbe } from "./render-probe.ts";
import { finishState, TestState } from "./test-state.ts";

type RenderProbe = Awaited<ReturnType<typeof prepareRenderProbe>>;

export const isolatedTest = test.extend<{
  isolatedState: TestState;
  profile: Profile;
  renderProbe: boolean;
  preparedRenderProbe: RenderProbe | undefined;
}>({
  profile: ["isolated", { option: true }],
  renderProbe: [false, { option: true }],
  preparedRenderProbe: [async ({ renderProbe }, use) => {
    await use(renderProbe ? await prepareRenderProbe() : undefined);
  }, { scope: "test", timeout: 120_000 }],
  isolatedState: async (
    { profile, preparedRenderProbe, context, renderProbe },
    use,
    info,
  ) => {
    if (renderProbe) info.setTimeout(150_000);
    const controller = await new Controller(
      `isolated-${info.workerIndex}-${randomUUID()}`,
      info.project.metadata.nativeVersion ??
        info.project.name.replace(/^(?:oc|scale)-/, ""),
    ).start(profile, preparedRenderProbe);
    try {
      const lease = await controller.call<TestLease>("beginTest", {
        identity: info.testId,
      });
      const state = new TestState(controller, lease, context);
      try {
        await use(state);
      } finally {
        await finishState(state, info);
      }
    } finally {
      await controller.stop();
    }
  },
});
