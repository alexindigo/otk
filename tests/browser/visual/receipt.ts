// SPDX-License-Identifier: LGPL-3.0-only
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FullConfig, Reporter, Suite } from "@playwright/test/reporter";
import map from "./scenes.json" with { type: "json" };

/** The coordinator owns the receipt, including across worker replacement. */
export default class VisualReceipt implements Reporter {
  private started = 0;
  private titles: string[] = [];

  onBegin(_config: FullConfig, suite: Suite) {
    this.started = performance.now();
    this.titles = suite.allTests().map((test) => test.title).sort();
  }

  async onEnd() {
    if (process.argv.includes("--list")) return;
    try {
      const root = process.env.OTK_TEST_RUN_ROOT;
      if (!root) throw new Error("Visual captures need the test:visual runner");
      const expected = Object.keys(map.frames).sort();
      const out = join(root, "visual");
      const files = (await readdir(out).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      })).filter((name) => name.endsWith(".json")).sort();
      const entries: Record<string, unknown> = Object.create(null);
      const failures: Record<string, string> = Object.create(null);
      let identity: unknown;
      for (const file of files) {
        const key = file.slice(0, -5);
        if (!Object.hasOwn(map.frames, key)) {
          throw new Error(`Unexpected frame receipt ${key}`);
        }
        const { receipt, entry, failures: frameFailures } = JSON.parse(
          await readFile(join(out, file), "utf8"),
        );
        identity ??= receipt;
        if (JSON.stringify(identity) !== JSON.stringify(receipt)) {
          throw new Error(`Visual receipt identity changed at ${key}`);
        }
        entries[key] = entry;
        Object.assign(failures, frameFailures);
      }
      const sameKeys = (keys: string[]) =>
        keys.join("\0") === expected.join("\0");
      const complete = sameKeys(this.titles) && sameKeys(Object.keys(entries));
      await writeFile(
        join(root, "visual.json"),
        JSON.stringify(
          {
            ...identity as object,
            entries,
            failures,
            complete,
            seconds: (performance.now() - this.started) / 1000,
          },
          null,
          2,
        ),
      );
      if (!complete || Object.keys(failures).length) {
        throw new Error(
          `Visual check ${complete ? "failed" : "incomplete"}: ${
            JSON.stringify(failures)
          }`,
        );
      }
    } catch (error) {
      console.error(String(error));
      return { status: "failed" as const };
    }
  }
}
