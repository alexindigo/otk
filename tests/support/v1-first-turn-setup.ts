// SPDX-License-Identifier: LGPL-3.0-only
import type { FakeLlm } from "./fake-llm.ts";
import { type OpencodeTest, waitFor } from "./opencode.ts";

/** Join V1's first native model turn in the lease's own project. */
export function v1FirstTurnSetup(
  native: Pick<OpencodeTest, "request">,
  fake: Pick<FakeLlm, "queueSetup">,
  directory: string,
  deferred: boolean,
) {
  let ready: Promise<void> | undefined;

  async function run() {
    const nonce = crypto.randomUUID();
    const prompt = `Initialize the fixture's scripted provider (${nonce}).`;
    const answer = `The fixture's scripted provider is ready (${nonce}).`;
    const { id } = await native.request<{ id: string }>("/session", {
      method: "POST",
      directory,
      body: { title: "Fixture provider readiness" },
    });
    const session = `/session/${id}`;
    const script = fake.queueSetup({ forPrompt: prompt, chunks: [answer] });
    try {
      await native.request(`${session}/message`, {
        method: "POST",
        directory,
        body: {
          model: { providerID: "fake", modelID: "scripted" },
          parts: [{ type: "text", text: prompt }],
        },
      });
      if (!script.consumed) {
        throw new Error(
          `V1 first-turn setup script was not consumed: ${directory}`,
        );
      }
      await waitFor(
        () =>
          native.request<{
            info: {
              role: string;
              finish?: string;
              time: { completed?: number };
            };
            parts: { type: string; text?: string }[];
          }[]>(`${session}/message`, { directory }),
        (history) =>
          history.some(({ info, parts }) =>
            info.role === "assistant" && info.finish === "stop" &&
            !!info.time.completed &&
            parts.some((part) => part.type === "text" && part.text === answer)
          ),
        60_000,
      );
    } finally {
      try {
        await native.request(session, { method: "DELETE", directory });
      } finally {
        script.dispose();
      }
    }
  }

  return function ensureV1FirstTurn(boundary: "beginTest" | "queueScript") {
    if (deferred && boundary === "beginTest") return;
    return ready ??= run();
  };
}
