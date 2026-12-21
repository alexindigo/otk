// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { dirname } from "@std/path";
import { launchFingerprint, loadSnapshot, snapshotFile } from "../snapshot.ts";

Deno.test("frozen injected launch keeps its schema 3 fingerprint", async () => {
  const data = await Deno.makeTempDir();
  try {
    const path = snapshotFile(data);
    await Deno.mkdir(dirname(path));
    const fixture = new URL(
      "./fixtures/frozen-injected-launch.json",
      import.meta.url,
    );
    await Deno.writeTextFile(path, await Deno.readTextFile(fixture), {
      mode: 0o600,
    });
    const snapshot = await loadSnapshot({
      instance: "other",
      home: "/home/example",
      data,
      releases: "/home/example/.local/share/otk/releases",
    });
    assert(snapshot);
    assertEquals(
      await launchFingerprint({
        ...snapshot,
        // The mounted data directory is part of the historical label.
        config: {
          ...snapshot.config,
          data: "/home/example/.local/share/otk/instances/other",
        },
      }),
      "a0fae2edb369ee096ed2c4d7006a21830841b818a702c29dec1a03c83722d509",
    );
  } finally {
    await Deno.remove(data, { recursive: true });
  }
});
