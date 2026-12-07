// SPDX-License-Identifier: LGPL-3.0-only
// The audit's observe runtime preserves production semantics. These hooks are
// not loaded by the shipped Vite config or the ordinary frontend build.
import { defineConfig, mergeConfig } from "vite";
import base from "../../web/vite.config.ts";

function spliceOnce(code: string, before: string, after: string): string {
  const start = code.indexOf(before);
  if (start < 0 || code.indexOf(before, start + before.length) >= 0) {
    throw new Error(`Pinned Solid observer changed: ${before}`);
  }
  return code.slice(0, start) + after + code.slice(start + before.length);
}

const changed = new Set<string>();
const rebuild = process.env.OTK_TEST_REBUILT_ARRAY === "1";

export default defineConfig(mergeConfig(base, {
  resolve: { conditions: ["module", "browser", "observe"] },
  build: { minify: false, sourcemap: true },
  plugins: [{
    name: "otk-render-observer",
    enforce: "pre",
    transform(source: string, id: string) {
      const instrument = (before: string, after: string) => {
        source = spliceOnce(source, before, after);
      };
      if (rebuild && id.endsWith("/packages/client/inbox.ts")) {
        changed.add("negative-control");
        instrument(
          "        if (!content.length) {\n          if (refreshEntityLink)",
          "        if (!content.length) {\n          current.inbox.tasks = current.inbox.tasks.map((task) => ({ ...task }));\n          advance();\n          if (refreshEntityLink)",
        );
      } else if (id.endsWith("/@solidjs/signals/dist/observe/core/core.js")) {
        changed.add("graph");
        instrument(
          "const n = e.Se(I);",
          'globalThis.otkRenderProbe?.run("compute", e); const n = e.Se(I);',
        );
        instrument(
          "            I = e.Se(I);",
          'globalThis.otkRenderProbe?.run("compute", e); I = e.Se(I);',
        );
        instrument(
          "    setupComputedNode(l, t);",
          "    globalThis.otkRenderProbe?.create(l); setupComputedNode(l, t);",
        );
      } else if (id.endsWith("/@solidjs/signals/dist/observe/core/effect.js")) {
        changed.add("effect");
        instrument(
          "const e = t.wt(t.ce, t.Mt);",
          'globalThis.otkRenderProbe?.run("apply", t); const e = t.wt(t.ce, t.Mt);',
        );
        instrument(
          "    recompute(n, true);\n    // A first pass",
          "    globalThis.otkRenderProbe?.create(n); recompute(n, true);\n    // A first pass",
        );
      } else if (id.endsWith("/solid-js/dist/solid.observe.js")) {
        changed.add("component");
        instrument(
          "return observedComponent(Comp, props || {}, name);",
          'globalThis.otkRenderProbe?.run("component", Comp, name); return observedComponent(Comp, props || {}, name);',
        );
      } else return;
      return { code: source, map: null };
    },
    generateBundle() {
      if (changed.size !== (rebuild ? 4 : 3)) {
        throw new Error(`Incomplete Solid probe: ${[...changed]}`);
      }
    },
  }],
}));
