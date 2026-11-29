// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { areaOf, inspect, viewSources } from "./state-lint.ts";

const platform = "packages/ui/terminal/ghostty/platform.ts";
const effects = "packages/ui/terminal/effects.ts";
const runtime = "packages/ui/terminal/ghostty/runtime.ts";
const source = (path: string) =>
  Deno.readTextFile(new URL(`../../${path}`, import.meta.url));

Deno.test("terminal native adapter accepts only its layout, effects and bundled assets", async () => {
  const sources = new Map(
    [...await viewSources()].filter(([path]) => areaOf(path) === "Terminal"),
  );
  assert(sources.has(platform) && sources.has(runtime) && sources.has(effects));
  assertEquals(inspect(sources).filter(({ rule }) => rule !== "S10"), []);
});

Deno.test("terminal native adapter rejects an altered receiver, sink or cleanup", async () => {
  const text = await source(platform);
  const mutations = [
    ["observer.disconnect()", "observer.unobserve(mount)", "ResizeObserver"],
    [
      "getComputedStyle(mount)",
      "getComputedStyle(document.body)",
      "getComputedStyle",
    ],
    [
      "element.getBoundingClientRect()",
      "document.body.getBoundingClientRect()",
      "getBoundingClientRect",
    ],
    ["width: mount.clientWidth", "width: canvas.clientWidth", "clientWidth"],
    [
      "height: mount.clientHeight",
      "height: scrollbar.clientHeight",
      "clientHeight",
    ],
    [
      "signal: binding.signal",
      "signal: new AbortController().signal",
      "addEventListener:computed",
    ],
  ] as const;
  for (const [before, after, operation] of mutations) {
    assertEquals(text.split(before).length, 2, before);
    const diagnostics = inspect(
      new Map([[platform, text.replace(before, after)]]),
    );
    assert(diagnostics.some((d) => d.operation === operation), operation);
  }
  const schedules = await source(effects);
  for (
    const [start, stop] of [["setTimeout", "clearTimeout"], [
      "setInterval",
      "clearInterval",
    ], ["requestAnimationFrame", "cancelAnimationFrame"]]
  ) {
    const diagnostics = inspect(
      new Map([[effects, schedules.replace(`${stop}(id)`, `${stop}(42)`)]]),
    );
    assert(diagnostics.some((d) => d.operation === start), start);
  }
  const wrongHandle = inspect(
    new Map([[effects, schedules.replace("stop(id)", "stop(undefined)")]]),
  );
  assertEquals(wrongHandle.map((d) => d.operation), [
    "setTimeout",
    "setInterval",
    "requestAnimationFrame",
  ]);
  const asset = await source(runtime);
  for (const other of ["./vendor/other.wasm", "https://example.test/runtime"]) {
    const diagnostics = inspect(
      new Map([[runtime, asset.replace("./vendor/ghostty-vt.wasm", other)]]),
    );
    assert(diagnostics.some((d) => d.rule === "S2"), other);
  }
  assert(
    inspect(new Map([["packages/ui/features/terminal/Other.ts", text]]))
      .length >= mutations.length,
  );
});
