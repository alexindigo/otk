// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  createDockerProfile,
  createMaterializedDockerProfile,
  dockerLocations,
  loadDockerProfile,
  recordedDockerProfiles,
} from "../config.ts";
import { SHIPPED_TEMPLATE } from "../templates.ts";

function unoccupiedPodman() {
  return Promise.resolve({ code: 1, stdout: "", stderr: "" });
}

Deno.test("createMaterializedDockerProfile stages profile.pending.json, runs materialize, and links profile.json atomically", async () => {
  const root = await Deno.makeTempDir();
  try {
    const home = join(root, "home");
    const state = join(root, "state");
    const workspace = join(home, "workspace");
    await Deno.mkdir(workspace, { recursive: true });
    await Deno.mkdir(state, { recursive: true });
    const env = { HOME: home };
    const template = { ...SHIPPED_TEMPLATE, mounts: [workspace], shared: [] };
    const owner = { kind: "project", id: "proj-1" } as const;
    const committed = new Set<string>();
    let observedPendingOnly = false;

    const profile = await createMaterializedDockerProfile(
      template,
      owner,
      1,
      state,
      env,
      {
        signal: new AbortController().signal,
        runner: unoccupiedPodman,
        async materialize(instance) {
          // While materialize runs, only profile.pending.json exists; unproofed scan ignores it.
          const during = await recordedDockerProfiles(state, env, (_k, err) => {
            throw err;
          });
          assertEquals(during, []);
          observedPendingOnly = true;
          committed.add(instance);
        },
      },
    );

    assert(observedPendingOnly);
    assertEquals(await loadDockerProfile(profile.key, state, env), profile);
    await assertRejects(
      () => Deno.lstat(join(profile.dataDir, "otk/profile.pending.json")),
      Deno.errors.NotFound,
    );
    const finalized = await recordedDockerProfiles(state, env, (_k, err) => {
      throw err;
    });
    assertEquals(finalized.map(({ key }) => key), [profile.key]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a staged profile seeds the private home before materialization", async () => {
  const root = await Deno.makeTempDir();
  try {
    const env = { HOME: join(root, "host") };
    const sourceHome = join(root, "previous", "home");
    const workspace = join(env.HOME, "workspace");
    await Deno.mkdir(workspace, { recursive: true });
    await Deno.mkdir(sourceHome, { recursive: true });
    await Deno.writeTextFile(join(sourceHome, ".gitconfig"), "source identity");
    await Deno.writeTextFile(join(env.HOME, ".gitconfig"), "host identity");
    const profile = await createMaterializedDockerProfile(
      { ...SHIPPED_TEMPLATE, mounts: [workspace], shared: [] },
      { kind: "program", id: "work" },
      2,
      join(root, "state"),
      env,
      {
        staged: true,
        sourceHome,
        signal: new AbortController().signal,
        runner: unoccupiedPodman,
        async materialize(instance) {
          const { data } = dockerLocations(instance, env);
          const identity = await Deno.readTextFile(
            join(data, "home/.gitconfig"),
          );
          assert(identity === "source identity");
        },
      },
    );
    assertEquals(profile.staged, true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("recordedDockerProfiles hides uncommitted pending profiles and recovers committed ones via witness", async () => {
  const root = await Deno.makeTempDir();
  try {
    const home = join(root, "home");
    const state = join(root, "state");
    const workspace = join(home, "workspace");
    await Deno.mkdir(workspace, { recursive: true });
    await Deno.mkdir(state, { recursive: true });
    const env = { HOME: home };
    const template = { ...SHIPPED_TEMPLATE, mounts: [workspace], shared: [] };
    const owner = { kind: "project", id: "proj-2" } as const;
    const invalid = (_key: string, err: unknown): never => {
      throw err;
    };

    const legacy = await createDockerProfile(
      template,
      owner,
      1,
      state,
      env,
      unoccupiedPodman,
    );

    // 1. Failure inside materialize leaves profile.pending.json uncommitted and invisible.
    let uncommittedKey = "";
    await assertRejects(
      () =>
        createMaterializedDockerProfile(template, owner, 2, state, env, {
          signal: new AbortController().signal,
          runner: unoccupiedPodman,
          materialize(instance) {
            uncommittedKey = instance;
            throw new Error("db write failed");
          },
        }),
      Error,
      "db write failed",
    );
    assert(uncommittedKey.startsWith("p-"));

    // 2. Crash after materialize commits (simulated by aborting before finalize) leaves
    //    profile.pending.json with a durable witness.
    const abortAfterCommit = new AbortController();
    let committedKey = "";
    await assertRejects(
      () =>
        createMaterializedDockerProfile(template, owner, 3, state, env, {
          signal: abortAfterCommit.signal,
          runner: unoccupiedPodman,
          materialize(instance) {
            committedKey = instance;
            abortAfterCommit.abort(new Error("crash before link"));
          },
        }),
      Error,
      "crash before link",
    );
    assert(committedKey.startsWith("p-"));

    // Without witness callback, only finalized legacy profile is visible.
    const withoutProof = await recordedDockerProfiles(state, env, invalid);
    assertEquals(withoutProof.map(({ key }) => key), [legacy.key]);

    // A failing witness callback reports via invalid("profile-paths") without hiding finalized profiles.
    const errors: string[] = [];
    const failedProof = await recordedDockerProfiles(
      state,
      env,
      (key) => errors.push(key),
      () => Promise.reject(new Error("store busy")),
    );
    assertEquals(failedProof.map(({ key }) => key), [legacy.key]);
    assertEquals(errors, ["profile-paths"]);

    // With witness proving committedKey (not uncommittedKey), only committedKey is recovered & finalized.
    let proofCalls = 0;
    const recovered = await recordedDockerProfiles(
      state,
      env,
      invalid,
      (keys) => {
        proofCalls++;
        assertEquals(
          [...keys].sort(),
          [committedKey, uncommittedKey].sort(),
        );
        return new Set([committedKey]);
      },
    );
    assertEquals(proofCalls, 1);
    assertEquals(
      recovered.map(({ key }) => key).sort(),
      [legacy.key, committedKey].sort(),
    );

    // Subsequent scan sees committedKey as already finalized without needing witness proof.
    const afterRecovery = await recordedDockerProfiles(state, env, invalid);
    assertEquals(
      afterRecovery.map(({ key }) => key).sort(),
      [legacy.key, committedKey].sort(),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
