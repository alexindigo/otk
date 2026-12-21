// SPDX-License-Identifier: LGPL-3.0-only
import type { IndexEntry } from "@otk/protocol";
import { OtkDb, permissionMigrations, PermissionStore } from "@otk/store";
import { PermissionFeature } from "../../core/features/approvals.ts";
import { hostedFailure } from "../../core/reports/contract-failure.ts";
import { IndexStore } from "../../core/index/store.ts";
import { fixture } from "./config.ts";

type ApprovalPort = NonNullable<
  ConstructorParameters<typeof PermissionFeature>[2]
>;

export function permissionEntry(id: string, parentID?: string): IndexEntry {
  return {
    id,
    parentID,
    directory: "/owned",
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "busy",
    digest: { state: "digesting", revision: 0, turns: {} },
    attention: {
      permissions: 1,
      childPermissions: 0,
      questions: 0,
      childQuestions: 0,
    },
  };
}

/** Compose the real approval journal and index around a supplied adapter port. */
export async function permissionHost(): Promise<{
  db: OtkDb;
  store: PermissionStore;
  index: IndexStore;
  attach(port: ApprovalPort): PermissionFeature;
}> {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db), index = new IndexStore();
  return {
    db,
    store,
    index,
    attach(port) {
      return new PermissionFeature(store, index, {
        ...port,
        replyPermission: async (...args) => {
          try {
            return await port.replyPermission(...args);
          } catch (error) {
            throw hostedFailure(error);
          }
        },
      });
    },
  };
}
