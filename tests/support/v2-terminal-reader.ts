// SPDX-License-Identifier: LGPL-3.0-only
import { DatabaseSync } from "node:sqlite";
import {
  type DigestPolicy,
  DigestScheduler,
  type SessionIndexView,
} from "@otk/harness";
import { v2DigestBinding } from "../../core/digest/providers.ts";
import { InstanceDigest } from "../../core/digest/runtime.ts";
import { providerAreaPath } from "../../core/digest/provider-area.ts";
import { cfg } from "./config.ts";

/** Scripted HTTP fixture, real native SQL and the production reader worker. */
export function v2TerminalReader(
  root: string,
  serviceFile: string,
  index: SessionIndexView,
) {
  const path = `${root}/v2-terminal-history.db`;
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE project(id TEXT PRIMARY KEY,worktree TEXT);
    CREATE TABLE session_v2(id TEXT PRIMARY KEY,project_id TEXT,directory TEXT,
      parent_id TEXT,time_created INTEGER,time_updated INTEGER,time_idle INTEGER,
      idle_outcome TEXT,title TEXT);
    CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,
      time_created INTEGER,time_updated INTEGER,data TEXT);
  `);
  const settings = cfg();
  const statePath = `${root}/v2-terminal-digest`;
  const binding = v2DigestBinding({
    serviceFile,
    db: path,
    requestms: settings.harness.requestms,
    attachments: settings.attachments,
  });
  let starts = 0;
  const owner = new InstanceDigest(
    {
      id: "test",
      digestStatePath: statePath,
    },
    {
      policy: { ...settings.digest, batch: 1, publishrows: 1 },
      ...binding,
    },
    () => {},
    {
      section() {},
      admission() {
        starts++;
      },
    },
  );
  owner.bindIndex(index);
  return {
    db,
    path,
    digest: owner.bridge,
    derivedFile: `${providerAreaPath(statePath, binding.provider)}/digest.db`,
    get starts() {
      return starts;
    },
  };
}

/** Use the real worker scheduler around an isolated scripted digest source. */
export function fixtureDigestScheduler(policy: DigestPolicy): DigestScheduler {
  return new DigestScheduler(policy, {
    freeMemory: () => Number.MAX_SAFE_INTEGER,
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => {
          clearTimeout(t);
          reject(signal.reason);
        }, { once: true });
      }),
  });
}
