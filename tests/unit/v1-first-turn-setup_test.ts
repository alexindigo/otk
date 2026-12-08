// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { FakeLlm } from "../support/fake-llm.ts";
import { tempDir, withResources } from "../support/resources.ts";
import { v1FirstTurnSetup } from "../support/v1-first-turn-setup.ts";

for (const deferred of [false, true]) {
  const boundary = deferred ? "before queue" : "at begin";
  Deno.test(`V1 first-turn setup joins the exact reply once ${boundary}`, () =>
    withResources("first turn setup", async () => {
      const fake = new FakeLlm();
      fake.strict();
      fake.queue({ chunks: ["Unrelated script"] });
      const before = { before: true };
      const after = { after: true };
      fake.requests.push(before);
      const evidence = join(await tempDir("first-turn-"), "requests.json");
      fake.recordRequests(evidence);
      const directory = "/owned/project";
      const order: string[] = [];
      let answer = "";
      let reads = 0;
      const setup = v1FirstTurnSetup(
        {
          async request<T>(path: string, options: {
            method?: string;
            directory?: string;
            body?: unknown;
          } = {}): Promise<T> {
            assertEquals(options.directory, directory);
            order.push(`${options.method ?? "GET"} ${path}`);
            if (path === "/session") {
              assert((options.body as { title: string }).title);
              return { id: "ses_setup" } as T;
            }
            if (options.method === "DELETE") {
              fake.requests.push(after);
              return true as T;
            }
            if (options.method === "POST") {
              const body = options.body as {
                model: unknown;
                parts: { type: string; text: string }[];
              };
              assertEquals(body.model, {
                providerID: "fake",
                modelID: "scripted",
              });
              assertEquals(body.parts[0].type, "text");
              const prompt = body.parts[0].text;
              assert(prompt);
              assertEquals(fake.pending, 2);
              const response = await fetch(
                `http://127.0.0.1:${fake.port}/v1/chat/completions`,
                {
                  method: "POST",
                  body: JSON.stringify({
                    stream: true,
                    messages: [{ role: "user", content: prompt }],
                  }),
                },
              );
              const sse = await response.text();
              const chunk = sse.split("\n").find((line) =>
                line.startsWith("data: {") && line.includes('"content"')
              );
              assert(chunk);
              answer = JSON.parse(chunk.slice(6)).choices[0].delta.content;
              return undefined as T;
            }
            reads++;
            return [{
              info: {
                role: "assistant",
                finish: reads === 2 ? "tool_calls" : "stop",
                time: { completed: reads === 1 ? undefined : 1 },
              },
              parts: [{
                type: "text",
                text: reads === 3 ? `${answer}!` : answer,
              }],
            }] as T;
          },
        },
        fake,
        directory,
        deferred,
      );

      await setup("beginTest");
      if (deferred) assertEquals(order, []);
      else assertEquals(order.at(-1), "DELETE /session/ses_setup");
      await setup("queueScript");
      await setup("queueScript");
      assertEquals(order, [
        "POST /session",
        "POST /session/ses_setup/message",
        ...Array(4).fill("GET /session/ses_setup/message"),
        "DELETE /session/ses_setup",
      ]);
      assertEquals(fake.requests, [before, after]);
      assertEquals(JSON.parse(await Deno.readTextFile(evidence)), [
        before,
        after,
      ]);
      assertEquals(fake.pending, 1);
      assertEquals(fake.unexpected, 0);
    }));
}

Deno.test("V1 first-turn setup rejects and withdraws an unconsumed script", () =>
  withResources("unused first turn setup", async () => {
    const fake = new FakeLlm();
    const calls: string[] = [];
    const setup = v1FirstTurnSetup(
      {
        request<T>(path: string, options?: { method?: string }): Promise<T> {
          calls.push(`${options?.method} ${path}`);
          return Promise.resolve({ id: "ses_setup" } as T);
        },
      },
      fake,
      "/owned/project",
      false,
    );
    await assertRejects(
      async () => await setup("beginTest"),
      Error,
      "was not consumed",
    );
    assertEquals(calls, [
      "POST /session",
      "POST /session/ses_setup/message",
      "DELETE /session/ses_setup",
    ]);
    assertEquals(fake.pending, 0);
  }));
