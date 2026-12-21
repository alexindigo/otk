// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { type BrowserNative, seedBrowserSession } from "./browser-native.ts";
import type {
  SyntheticProjectSeed,
  SyntheticSessionSeed,
  SyntheticV2Seed,
} from "./fixture-control.ts";

export type { SyntheticProjectSeed, SyntheticSessionSeed, SyntheticV2Seed };

export interface SyntheticUpgradeTaskInput {
  id: string;
  name: string;
  sessionID: string;
}

export interface SyntheticUpgradeSeedInput {
  directory: string;
  tasks: readonly SyntheticUpgradeTaskInput[];
  ownerSessionIDs: readonly string[];
  firstSeen?: number;
}

const TASKS_V3_MIGRATIONS = [
  new URL(
    "../../packages/store/features/migrations/tasks/001.sql",
    import.meta.url,
  ),
  new URL(
    "../../packages/store/features/migrations/tasks/002.sql",
    import.meta.url,
  ),
  new URL(
    "../../packages/store/features/migrations/tasks/003.sql",
    import.meta.url,
  ),
] as const;

const SESSION_OWNERS_MIGRATIONS = [
  new URL(
    "../../packages/store/features/migrations/session-owners/001.sql",
    import.meta.url,
  ),
  new URL(
    "../../packages/store/features/migrations/session-owners/002.sql",
    import.meta.url,
  ),
] as const;

async function initSyntheticGitProject(
  root: string,
  name: "alpha" | "beta" | "gamma",
): Promise<SyntheticProjectSeed> {
  const directory = join(root, "synthetic", name);
  await Deno.mkdir(directory, { recursive: true });
  const git = await new Deno.Command("git", {
    args: ["init", "-b", "master", directory],
    stdout: "null",
    stderr: "piped",
    signal: AbortSignal.timeout(5000),
  }).output();
  if (!git.success) {
    throw new Error(new TextDecoder().decode(git.stderr));
  }
  await Deno.writeTextFile(
    join(directory, "README.md"),
    `# Synthetic ${name}\n`,
  );
  return { name, directory };
}

async function seedTurnSession(
  oc: BrowserNative,
  directory: string,
  spec: { title: string; prompt: string; reply: string; createdAt: number },
): Promise<SyntheticSessionSeed> {
  const seeded = await seedBrowserSession(
    oc,
    {
      title: spec.title,
      messages: [
        {
          type: "user",
          text: spec.prompt,
          time: { created: spec.createdAt },
        },
        {
          type: "assistant",
          agent: "build",
          model: { providerID: "fake", id: "scripted" },
          content: [{ type: "text", text: spec.reply }],
          time: {
            created: spec.createdAt + 1,
            streamed: spec.createdAt + 2,
            completed: spec.createdAt + 3,
          },
        },
      ],
    },
    directory,
  );
  const id = String(seeded.id);
  const nativeID = "nativeID" in seeded ? String(seeded.nativeID) : id;
  return {
    id,
    nativeID,
    directory,
    title: spec.title,
    prompt: spec.prompt,
    reply: spec.reply,
  };
}

/** Populate an isolated V2 harness with three synthetic git projects and six sessions. */
export async function seedSyntheticV2Harness(
  oc: BrowserNative,
): Promise<SyntheticV2Seed> {
  const alpha = await initSyntheticGitProject(oc.root, "alpha");
  const beta = await initSyntheticGitProject(oc.root, "beta");
  const gamma = await initSyntheticGitProject(oc.root, "gamma");
  for (const project of [alpha, beta, gamma]) {
    await oc.readyDirectory(project.directory);
  }
  const baseTime = Date.now() - 60_000;
  const alphaA = await seedTurnSession(oc, alpha.directory, {
    title: "Alpha witness A",
    prompt: "SYNTH_ALPHA_A_PROMPT",
    reply: "SYNTH_ALPHA_A_REPLY",
    createdAt: baseTime + 100,
  });
  const alphaB = await seedTurnSession(oc, alpha.directory, {
    title: "Alpha witness B",
    prompt: "SYNTH_ALPHA_B_PROMPT",
    reply: "SYNTH_ALPHA_B_REPLY",
    createdAt: baseTime + 200,
  });
  const beta1 = await seedTurnSession(oc, beta.directory, {
    title: "Beta witness 1",
    prompt: "SYNTH_BETA_1_PROMPT",
    reply: "SYNTH_BETA_1_REPLY",
    createdAt: baseTime + 300,
  });
  const beta2 = await seedTurnSession(oc, beta.directory, {
    title: "Beta witness 2",
    prompt: "SYNTH_BETA_2_PROMPT",
    reply: "SYNTH_BETA_2_REPLY",
    createdAt: baseTime + 400,
  });
  const gamma1 = await seedTurnSession(oc, gamma.directory, {
    title: "Gamma witness 1",
    prompt: "SYNTH_GAMMA_1_PROMPT",
    reply: "SYNTH_GAMMA_1_REPLY",
    createdAt: baseTime + 500,
  });
  const gamma2 = await seedTurnSession(oc, gamma.directory, {
    title: "Gamma witness 2",
    prompt: "SYNTH_GAMMA_2_PROMPT",
    reply: "SYNTH_GAMMA_2_REPLY",
    createdAt: baseTime + 600,
  });
  return {
    projects: { alpha, beta, gamma },
    sessions: {
      alphaA,
      alphaB,
      all: [alphaA, alphaB, beta1, beta2, gamma1, gamma2],
    },
  };
}

/** Pre-seed a v3 tasks + session_owners otk.db so startup migrates to v4 and auto-enables. */
export function seedSyntheticUpgradeOtkDb(
  statePath: string,
  input: SyntheticUpgradeSeedInput,
): string {
  Deno.mkdirSync(statePath, { recursive: true });
  const dbPath = join(statePath, "otk.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE otk_migrations (
      feature TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      PRIMARY KEY (feature, version)
    )`);
    const recordMigration = db.prepare(
      "INSERT INTO otk_migrations(feature, version) VALUES (?, ?)",
    );
    for (const [index, url] of TASKS_V3_MIGRATIONS.entries()) {
      db.exec(Deno.readTextFileSync(url));
      recordMigration.run("tasks", index + 1);
    }
    for (const [index, url] of SESSION_OWNERS_MIGRATIONS.entries()) {
      db.exec(Deno.readTextFileSync(url));
      recordMigration.run("session-owners", index + 1);
    }
    const insertTask = db.prepare(
      "INSERT INTO tasks(id, directory, name, position) VALUES (?, ?, ?, ?)",
    );
    const insertMember = db.prepare(
      "INSERT INTO task_sessions(task, session, position) VALUES (?, ?, ?)",
    );
    for (const [index, task] of input.tasks.entries()) {
      insertTask.run(task.id, input.directory, task.name, index);
      insertMember.run(task.id, task.sessionID, 0);
    }
    const firstSeen = input.firstSeen ?? Date.now();
    const insertOwner = db.prepare(
      "INSERT INTO session_owners(session_id, instance_id, first_seen) VALUES (?, 'host', ?)",
    );
    for (const sessionID of new Set(input.ownerSessionIDs)) {
      insertOwner.run(sessionID, firstSeen);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

/** Extract server-side browser operation failure lines from sidecar logs. */
export function browserOperationErrorLines(logs: readonly string[]): string[] {
  const lines: string[] = [];
  for (const log of logs) {
    for (const line of log.split(/\r?\n/)) {
      if (line.trimStart().startsWith("operation browser:")) {
        lines.push(line.trim());
      }
    }
  }
  return lines;
}
