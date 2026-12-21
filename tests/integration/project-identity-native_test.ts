// SPDX-License-Identifier: LGPL-3.0-only
import { testPublication } from "../support/transcript-publication.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { OperationFailure } from "@otk/protocol";
import { DatabaseSync } from "node:sqlite";
import { FakeLlm } from "../support/fake-llm.ts";
import { test } from "../support/resources.ts";
import { nativeKind, nativeVersion } from "../support/native.ts";
import { OpencodeTest, waitFor } from "../support/opencode.ts";
import { OpencodeV2Test } from "../support/opencode-v2.ts";
import { inboxProjects, projectHierarchy } from "@otk/client";
import { ProjectEvidenceReconciler } from "../../core/index/project-evidence.ts";
import { ProjectSummaries } from "../../core/index/project-summaries.ts";
import { DigestBridge } from "../../core/digest/bridge.ts";
import { hostedAdmission } from "../../core/reports/admission.ts";
import { cfg } from "../support/config.ts";
import { nativeDigest } from "../support/native-testing.ts";
import { registration as v1Registration } from "@otk/harness-opencode-v1";
import {
  hostedFixture,
  hostedRegistration,
} from "../support/hosted-registration.ts";
import { registration } from "@otk/harness-opencode-v2-server";

async function seeds(
  oc: OpencodeTest | OpencodeV2Test,
  stage: string,
) {
  const settings = cfg();
  const bridge = new DigestBridge({
    statePath: oc.root + "/identity-" + stage,
    provider: nativeKind,
    native: oc instanceof OpencodeV2Test
      ? {
        serviceFile: oc.serviceFile,
        db: oc.db,
        requestms: settings.harness.requestms,
        attachments: settings.attachments,
      }
      : {
        harness: { ...settings.harness, db: oc.db, url: oc.url },
        index: settings.index,
        attachments: settings.attachments,
      },
    policy: settings.digest,
    publish() {},
  });
  try {
    const projects =
      (await bridge.projects(1, AbortSignal.timeout(10_000))).projects;
    const owner = new ProjectSummaries(
      () => ({ seen: 0, finish: 0 }),
      () => {},
    );
    owner.seed(projects);
    const settled = Promise.withResolvers<void>();
    const roster = [
      ...new Set([
        ...owner.values.keys(),
        ...projects.map(({ directory }) => owner.leaf(directory)),
      ]),
    ];
    const evidence = new ProjectEvidenceReconciler(
      {
        evidenceRequest: (directory, directories) =>
          owner.identity.evidenceRequest(directory, directories),
        reconcileEvidence: (facts) => {
          const change = owner.identity.reconcileEvidence(facts);
          owner.evidence(change);
          return change;
        },
      },
      (request, signal) => bridge.projectEvidence(request, signal),
      () => {},
      settled.resolve,
    );
    try {
      evidence.roster(roster);
      if (roster.length) await settled.promise;
      return owner;
    } finally {
      await evidence.close();
    }
  } finally {
    await bridge.stop();
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await new Deno.Command("git", {
    cwd,
    args,
    stdout: "piped",
    stderr: "piped",
    env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  }).output();
  if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout);
}

async function seed(oc: { directory: string }) {
  await Deno.writeTextFile(oc.directory + "/seed", "fixture\n");
  await git(oc.directory, "add", "seed");
  await git(
    oc.directory,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-m",
    "Fixture root",
  );
  await git(
    oc.directory,
    "worktree",
    "add",
    "-b",
    "topic",
    oc.directory + ".tree",
  );
  await Deno.mkdir(oc.directory + ".tree/src");
}

test(`native ${nativeVersion}: project names reach summaries and survive restart`, async () => {
  const fake = new FakeLlm();
  const oc = nativeKind === "opencode-v2-server"
    ? await OpencodeV2Test.start(fake, { prepare: seed })
    : await OpencodeTest.start(fake, { bash: "ask" }, { prepare: seed });
  const { projectID } = oc instanceof OpencodeV2Test
    ? await oc.api.session.create({ location: { directory: oc.directory } })
    : await oc.session<{ id: string; projectID: string }>("/session", {
      method: "POST",
      body: { title: "Project fixture" },
    });
  assert(projectID && projectID !== "global");
  const target = { directory: oc.directory, projectID };
  const settings = cfg();

  async function withAdapter(
    stage: string,
    run: (
      edit: NonNullable<
        ReturnType<typeof hostedRegistration>["capabilities"]["projectEdit"]
      >,
      name: () => string | undefined,
      trace: string[],
    ) => Promise<void>,
  ) {
    const trace: string[] = [];
    const fetcher: typeof fetch = (input, init) => {
      const path =
        new URL(input instanceof Request ? input.url : input).pathname;
      if (/\/projects?(\/|$)/.test(path)) {
        trace.push(
          `${
            init?.method ?? (input instanceof Request ? input.method : "GET")
          } ${path}`,
        );
      }
      return fetch(input, init);
    };
    const bridge = new DigestBridge({
      ...nativeDigest(oc),
      statePath: oc.root + "/names-" + stage,
      policy: settings.digest,
      publish() {},
    });
    const adapter = oc instanceof OpencodeV2Test
      ? hostedFixture(
        registration,
        {
          serviceFile: oc.serviceFile,
          harness: settings.harness,
          messages: settings.messages,
          nativeDbPath: oc.db,
        },
        { digest: bridge, ownDigest: true, nativeDbPath: oc.db },
        testPublication(settings.messages),
        undefined,
        () => {},
        fetcher,
      )
      : hostedRegistration(
        v1Registration(
          {
            ...settings,
            harness: { ...settings.harness, db: oc.db, url: oc.url },
          },
          fetcher,
        ),
        settings.messages,
        undefined,
        undefined,
        undefined,
        hostedAdmission(bridge.admission.bind(bridge)),
      );
    const summaries = new ProjectSummaries(
      () => ({ seen: 0, finish: 0 }),
      (row) => trace.push(`summary ${row.directory}`),
    );
    const bootstrapped = Promise.withResolvers<void>();
    try {
      await adapter.core.start({
        connection() {},
        indexReset() {},
        indexUpsert() {},
        indexRemove() {},
        content() {},
        invalidate() {},
        bootstrapComplete: bootstrapped.resolve,
        projectSeeds(rows) {
          trace.push("seed inventory");
          summaries.seed(rows);
        },
        projectMetadata: (value, source) => summaries.metadata(value, source),
      });
      const name = () => summaries.values.get(oc.directory)?.presentation?.name;
      await waitFor(
        () => summaries.values.get(oc.directory)?.presentation?.id,
        (id) => id === projectID,
      );
      // Seed chunks can supply the identity before the startup inventory's
      // terminal publication. Measure none of that startup traffic as an edit.
      await bootstrapped.promise;
      const edit = adapter.capabilities.projectEdit;
      assert(edit);
      await run(edit, name, trace);
    } finally {
      await adapter.core.stop();
    }
  }

  await withAdapter("before", async (edit, name, trace) => {
    assertEquals(name() || "", "");
    trace.length = 0;
    assertEquals(
      (await (await edit.prepare(target, { name: "Renamed fixture" }))()).values
        .name,
      "Renamed fixture",
    );
    await waitFor(name, (value) => value === "Renamed fixture");
    assertEquals(trace.filter((line) => line.startsWith("PATCH ")).length, 1);
    assertEquals(trace.filter((line) => /^GET .*\/projects?$/.test(line)), []);
    assertEquals(trace.filter((line) => line === "seed inventory"), []);
    assertEquals(trace.filter((line) => line.startsWith("summary ")), [
      `summary ${oc.directory}`,
    ]);
    if (oc instanceof OpencodeV2Test) {
      await oc.api.project.update({ projectID, name: "External name" });
    } else {
      await oc.request(`/project/${projectID}`, {
        method: "PATCH",
        body: { name: "External name" },
      });
    }
    await waitFor(name, (value) => value === "External name");
    assertEquals(trace.filter((line) => line.startsWith("summary ")), [
      `summary ${oc.directory}`,
      `summary ${oc.directory}`,
    ]);
    const writesBeforeConflict = trace.filter((line) =>
      line.startsWith("PATCH ")
    ).length;
    const conflict = await assertRejects(async () => {
      await (await edit.prepare(target, { name: "Stale write" }, undefined, {
        name: "Renamed fixture",
      }))();
    }, OperationFailure);
    assertEquals(conflict.code, "project.conflict");
    assertEquals(
      trace.filter((line) => line.startsWith("PATCH ")).length,
      writesBeforeConflict,
    );
    assertEquals((await edit.read(oc.directory)).values.name, "External name");
    assertEquals(
      (await (await edit.prepare(target, { name: "" }, undefined, {
        name: "External name",
      }))()).values.name,
      "",
    );
    await waitFor(name, (value) => !value);
    await (await edit.prepare(target, { name: "Persisted fixture" }))();
    await waitFor(name, (value) => value === "Persisted fixture");
  });
  await oc.restart();
  await withAdapter("after", async (_edit, name) => {
    await waitFor(name, (value) => value === "Persisted fixture");
  });
});

function projection(owner: ProjectSummaries) {
  const summaries = Object.fromEntries(owner.values);
  return projectHierarchy(inboxProjects([], {
    projects: [],
    tasks: [],
    seen: {},
    finishes: {},
    pathTemplates: [],
    summaries,
  }, Date.now())).map((r) => ({
    directory: r.directory,
    depth: r.depth ?? 0,
    group: r.group,
    topology: r.topology,
    availability: summaries[r.directory]?.availability,
    scopes: summaries[r.directory]?.scopes,
    sessionCount: summaries[r.directory]?.sessionCount,
  }));
}

test(`native ${nativeVersion}: removed worktree keeps durable identity and exact population`, async () => {
  const fake = new FakeLlm();
  const stages: unknown[] = [];
  const evidence = ".test-state/project-identity";
  await Deno.mkdir(evidence, { recursive: true });
  if (nativeKind === "opencode-v2-server") {
    const oc = await OpencodeV2Test.start(fake, { prepare: seed });
    const main = await oc.api.session.create({
      location: { directory: oc.directory },
      title: "Main",
    });
    const tree = oc.directory + ".tree";
    const child = await oc.api.session.create({
      location: { directory: tree + "/src" },
      title: "Tree",
    });
    assertEquals(main.projectID, child.projectID);
    const db = new DatabaseSync(oc.db, { readOnly: true });
    try {
      const snap = async (stage: string) => {
        const reported = await oc.api.project.list({ archived: true });
        const rows = db.prepare(
          "SELECT id,project_id,workspace_id,directory,path FROM session_v2 ORDER BY id",
        ).all();
        const view = projection(await seeds(oc, stage));
        stages.push({
          stage,
          reported,
          worktrees: db.prepare("SELECT * FROM worktree").all(),
          projectDirectory: db.prepare("SELECT * FROM project_directory")
            .all(),
          rows,
          view,
        });
        return view;
      };
      const before = await snap("before");
      assertEquals(before.find((r) => r.directory === tree)?.depth, 1);
      const nativeTree = oc.directory + ".native-tree";
      await git(
        oc.directory,
        "worktree",
        "add",
        "--detach",
        nativeTree,
        "HEAD",
      );
      await Deno.mkdir(nativeTree + "/src");
      const nativeChild = await oc.api.session.create({
        location: { directory: nativeTree + "/src" },
        title: "Native removed tree",
      });
      assertEquals(nativeChild.projectID, main.projectID);
      await oc.api.worktree.remove({
        projectID: main.projectID,
        directory: nativeTree,
        force: false,
      });
      const nativeRemoved = await snap("native-removed");
      assertEquals(
        nativeRemoved.find((r) => r.directory === nativeTree)?.depth,
        1,
      );
      assertEquals(
        nativeRemoved.find((r) => r.directory === nativeTree)?.availability,
        // 2.69: stored native affiliation names its repository; it is absent.
        "removed",
      );
      assertEquals(
        nativeRemoved.find((r) => r.directory === nativeTree)?.sessionCount,
        1,
      );
      await git(oc.directory, "worktree", "remove", tree);
      await git(oc.directory, "branch", "-d", "topic");
      const unrefreshed = await snap("removed-before-refresh");
      assertEquals(unrefreshed.find((r) => r.directory === tree)?.depth, 1);
      await oc.api.worktree.refresh({ projectID: main.projectID });
      const after = await snap("removed-after-refresh");
      assertEquals(
        db.prepare("SELECT project_id FROM session_v2 WHERE id=?").get(child.id)
          ?.project_id,
        main.projectID,
      );
      assertEquals(
        (await oc.api.session.get({ sessionID: child.id })).projectID,
        main.projectID,
      );
      assertEquals(after.find((r) => r.directory === tree)?.depth, 1);
      assertEquals(
        after.find((r) => r.directory === tree)?.availability,
        // 2.69: recorded repository plus verified absence, not absence alone.
        "removed",
      );
      assertEquals(after.find((r) => r.directory === tree)?.scopes, [
        tree,
        tree + "/src",
      ]);
      assertEquals(after.find((r) => r.directory === tree)?.sessionCount, 1);
      assertEquals(
        after.find((r) => r.directory === oc.directory)?.sessionCount,
        3,
      );
      await oc.restart();
      assertEquals(
        (await snap("cold-restart")).find((r) => r.directory === tree)?.depth,
        1,
      );
      const moved = oc.directory + ".moved";
      await Deno.rename(oc.directory, moved);
      const newSession = await oc.api.session.create({
        location: { directory: moved },
        title: "Moved main",
      });
      assertEquals(newSession.projectID, main.projectID);
      const renamed = await snap("main-renamed");
      assertEquals(renamed.find((r) => r.directory === oc.directory)?.depth, 1);
      await oc.api.worktree.refresh({ projectID: main.projectID });
      const renamedRefreshed = await snap("main-renamed-after-refresh");
      assertEquals(
        renamedRefreshed.find((r) => r.directory === oc.directory)?.depth,
        1,
      );
      await Deno.remove(moved, { recursive: true });
      const deleted = await snap("all-directories-deleted");
      assertEquals(
        deleted.find((r) => r.directory === tree)?.topology?.canonicalRoot,
        moved,
      );
      assertEquals(deleted.find((r) => r.directory === moved)?.sessionCount, 4);
      assertEquals(
        db.prepare("SELECT COUNT(*) AS count FROM session_v2 WHERE id=?").get(
          child.id,
        )?.count,
        1,
      );
    } finally {
      db.close();
      await Deno.writeTextFile(
        `${evidence}/native-${nativeVersion}.json`,
        JSON.stringify(stages, null, 2),
      );
    }
  } else {
    const oc = await OpencodeTest.start(fake, { bash: "ask" }, {
      prepare: seed,
    });
    const main = await oc.session<{ id: string; projectID: string }>(
      "/session",
      { method: "POST", body: { title: "Main" } },
    );
    const tree = oc.directory + ".tree";
    const child = await oc.session<{ id: string; projectID: string }>(
      "/session",
      { method: "POST", directory: tree + "/src", body: { title: "Tree" } },
    );
    assertEquals(main.projectID, child.projectID);
    const db = new DatabaseSync(oc.db, { readOnly: true });
    try {
      const snap = async (stage: string) => {
        const response = await fetch(oc.url + "/project");
        assert(response.ok);
        const reported = await response.json();
        const view = projection(await seeds(oc, stage));
        stages.push({
          stage,
          reported,
          projectDirectory: db.prepare("SELECT * FROM project_directory").all(),
          rows: db.prepare(
            "SELECT id,project_id,workspace_id,directory FROM session",
          ).all(),
          view,
        });
        return view;
      };
      assertEquals(
        (await snap("before")).find((r) => r.directory === tree)?.depth,
        1,
      );
      await git(oc.directory, "worktree", "remove", "--force", tree);
      await git(oc.directory, "branch", "-d", "topic");
      await snap("removed-before-instance-refresh");
      await oc.restart();
      await oc.session("/session", {
        method: "POST",
        body: { title: "Reopen main" },
      });
      const after = await snap("removed-after-instance-refresh");
      assertEquals(
        db.prepare("SELECT project_id FROM session WHERE id=?").get(
          child.nativeID,
        )?.project_id,
        main.projectID,
      );
      assertEquals(after.find((r) => r.directory === tree)?.depth, 1);
      assertEquals(
        after.find((r) => r.directory === tree)?.availability,
        // 2.69: stored native affiliation names its repository; it is absent.
        "removed",
      );
      assertEquals(after.find((r) => r.directory === tree)?.sessionCount, 1);
      assertEquals(
        after.find((r) => r.directory === oc.directory)?.sessionCount,
        3,
      );
    } finally {
      db.close();
      await Deno.writeTextFile(
        `${evidence}/native-${nativeVersion}.json`,
        JSON.stringify(stages, null, 2),
      );
    }
  }
});
