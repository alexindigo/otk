// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertExists, assertStrictEquals } from "@std/assert";
import { createMemo, createRoot, createSignal, flush } from "solid-js";
import ts from "typescript";
import {
  activeTurnKey,
  createEntityStateStore,
  createSessionActivityCut,
  createTranscriptProjection,
  presentedEntity,
  type Selection,
} from "@otk/client";
import { DEFAULT_PREFS, type EntityState } from "@otk/protocol";
import { createWorkModel } from "../../components/work-log.ts";

/** Exercise the shell's actual cached factory without mounting its DOM runtime. */
async function verifyShellWorkModel(): Promise<void> {
  const source = await Deno.readTextFile(
    new URL("../../state/shell.ts", import.meta.url),
  );
  const file = ts.createSourceFile(
    "shell.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let factory: ts.Expression | undefined;
  function inspect(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
      node.name.text === "workModel"
    ) factory = node.initializer;
    ts.forEachChild(node, inspect);
  }
  inspect(file);
  assertExists(factory);
  const { outputText } = ts.transpileModule(
    `const workModel = ${factory.getText(file)};`,
    { compilerOptions: { target: ts.ScriptTarget.ESNext } },
  );
  createRoot((dispose) => {
    try {
      const running: EntityState = {
        ...presentedEntity("session", "s", "working"),
        evidence: {
          nativeRun: true,
          work: true,
          permissions: 0,
          questions: 0,
          descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
        },
      };
      const [entity, setEntity] = createSignal(running);
      const store = createEntityStateStore({
        read: () => ({ "session:s": entity() }),
      });
      const transcript = createTranscriptProjection();
      transcript.reset([{
        id: "a",
        sessionID: "s",
        role: "assistant",
        time: { created: 0 },
        agent: "build",
        cost: null,
        interrupted: false,
        parts: [{ id: "work", kind: "meta" }],
        tokens: {
          input: null,
          output: null,
          reasoning: null,
          cache: { read: null, write: null },
        },
      }]);
      const reply = transcript.state.repliesByID["reply:a"];
      const permissions: unknown[] = [];
      const dependencies = {
        createMemo,
        activeTurnKey,
        createWorkModel,
        activityCut: () => createSessionActivityCut(store, "s"),
        workModels: new WeakMap(),
        session: { state: {}, transcripts: { get: () => transcript } },
        toggles: { state: { prefs: DEFAULT_PREFS } },
        entry: () => undefined,
        sidecars: {
          connection: () => ({
            attention: { permissions: () => permissions },
          }),
        },
        liveClock: { now: () => 10, retain: () => () => {} },
        o: {
          parts: {
            presentation: () => ({
              work: { start: 0 },
              run: { label: "Work" },
            }),
          },
        },
      };
      const workModel = new Function(
        ...Object.keys(dependencies),
        `${outputText}\nreturn workModel;`,
      )(...Object.values(dependencies)) as (
        target: Selection,
      ) => ReturnType<typeof createWorkModel>;
      const target = { sidecarId: "local", sessionID: "s" };
      const [revision, setRevision] = createSignal(0);
      let evaluations = 0;
      const selection = createMemo(() => {
        revision();
        evaluations++;
        const model = workModel(target);
        return {
          model,
          live: model.runs(reply.key)?.live?.key,
          sliceLive: model.sliceRuns(reply.key, reply.segments, true)?.live
            ?.key,
        };
      });
      const initial = selection();
      assertEquals(initial.live, "work");
      assertEquals(initial.sliceLive, "work");
      for (const active of [false, true, false, true]) {
        const before = evaluations;
        setRevision((value) => value + 1);
        flush();
        assertEquals(evaluations > before, true);
        assertStrictEquals(selection().model, initial.model);
        setEntity({
          ...running,
          evidence: { ...running.evidence!, nativeRun: active || undefined },
        });
        flush();
        const expected = active ? "work" : undefined;
        assertEquals(selection().live, expected);
        assertEquals(selection().sliceLive, expected);
        assertEquals(initial.model.runs(reply.key)?.live?.key, expected);
      }
    } finally {
      dispose();
    }
  });
}

if (import.meta.main) await verifyShellWorkModel();
