// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ProjectChange,
  ProjectOrderStore,
  ProjectRecord,
  Projects,
  ProjectTemplates,
  ReceiptKey,
  RequestRecord,
  Requests,
  TemplateChange,
  WriterPublication,
  WriterRegistry,
} from "@otk/store";
import {
  orderMoveReceipt,
  templatesReceipt,
  visitReceipt,
} from "../features/inbox-receipts.ts";
import { completeLocalTransaction } from "../requests/local-completion.ts";

export type ProjectTemplateCompletion = {
  "projects.templates": {
    input: {
      key: Readonly<ReceiptKey>;
      expectedSeq: number;
      templates: string[];
    };
    result: {
      record: Readonly<RequestRecord>;
      value: string[];
      changes: TemplateChange[];
    };
  };
};

export type ProjectVisitCompletion = {
  "projects.visit": {
    input: {
      key: Readonly<ReceiptKey>;
      expectedSeq: number;
      directory: string;
      active: boolean;
    };
    result: {
      record: Readonly<RequestRecord>;
      value: ProjectRecord | null;
      changes: ProjectChange[];
    };
  };
};

export type ProjectMoveCompletion = {
  "projects.move": {
    input:
      & { key: Readonly<ReceiptKey>; expectedSeq: number; id: string }
      & ({ before: string } | { after: string });
    result: {
      record: Readonly<RequestRecord>;
      value: true;
      order: ReturnType<ProjectOrderStore["pendingChanges"]>;
    };
  };
};

export function projectMoveCompletionRegistry(
  order: ProjectOrderStore,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<ProjectMoveCompletion> {
  return {
    "projects.move": function completeProjectMove(input, tx) {
      const completed = completeLocalTransaction(
        tx,
        function moveProject(scope) {
          order.move(input.key.principal, input.id, input, scope);
          return true as const;
        },
        orderMoveReceipt.encode,
        orderMoveReceipt.validate,
        (patch, scope) => {
          const record = requests.transition(input.key, input.expectedSeq, {
            ...patch,
            updated_at: now(),
          }, scope);
          if (
            record.method !== "projects.move" || record.execution !== "local"
          ) {
            throw new Error("Receipt does not match project move");
          }
          return record;
        },
      );
      return { ...completed, order: order.pendingChanges(tx) };
    },
  };
}

export function projectTemplateCompletionRegistry(
  store: ProjectTemplates,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<ProjectTemplateCompletion> {
  return {
    "projects.templates": function completeProjectTemplates(input, tx) {
      const completed = completeLocalTransaction(
        tx,
        (scope) => store.set(input.templates, scope),
        templatesReceipt.encode,
        templatesReceipt.validate,
        (patch, scope) => {
          const record = requests.transition(input.key, input.expectedSeq, {
            ...patch,
            updated_at: now(),
          }, scope);
          if (
            record.method !== "projects.templates" ||
            record.execution !== "local"
          ) {
            throw new Error("Receipt does not match project templates");
          }
          return record;
        },
      );
      return { ...completed, changes: store.pendingChanges(tx) };
    },
  };
}

export type ProjectMetadataCommands = {
  "projects.materialize": {
    input: { user: string };
    result: ProjectChange[];
  };
  "projects.discover": {
    input: { directories: readonly string[] };
    result: ProjectChange[];
  };
  "projects.reactivate": {
    input: { user: string; directory: string };
    result: ProjectChange[];
  };
};

/** Project discovery and activity admission use the same owner as user edits. */
export function projectMetadataRegistry(
  store: Projects,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<ProjectMetadataCommands & ProjectVisitCompletion> {
  return {
    "projects.materialize": function materializeProjectInventory({ user }, tx) {
      store.materialize(user, tx);
      return store.pendingChanges(tx);
    },
    "projects.discover": function discoverProjectDirectories(
      { directories },
      tx,
    ) {
      for (const directory of new Set(directories)) {
        store.discover(directory, tx);
      }
      return store.pendingChanges(tx);
    },
    "projects.reactivate": function reactivateProjectFromActivity(
      { user, directory },
      tx,
    ) {
      store.reactivate(user, directory, tx);
      return store.pendingChanges(tx);
    },
    "projects.visit": function completeProjectVisit(input, tx) {
      const user = input.key.principal;
      const completed = completeLocalTransaction(
        tx,
        function recordVisit(scope) {
          if (input.active) store.activate(user, input.directory, scope);
          return store.find(user, input.directory)
            ? store.visit(user, input.directory, scope)
            : null;
        },
        visitReceipt.encode,
        visitReceipt.validate,
        (patch, scope) => {
          const record = requests.transition(input.key, input.expectedSeq, {
            ...patch,
            updated_at: now(),
          }, scope);
          if (
            record.method !== "projects.visit" || record.execution !== "local"
          ) {
            throw new Error("Receipt does not match project visit");
          }
          return record;
        },
      );
      return { ...completed, changes: store.pendingChanges(tx) };
    },
  };
}

export function projectMetadataAcks(store: Projects) {
  return function installAcknowledgedProjects(
    publication: WriterPublication<
      ProjectMetadataCommands & ProjectVisitCompletion
    >,
  ): undefined {
    const changes = publication.name === "projects.visit"
      ? publication.value.changes
      : publication.value;
    for (const change of changes) store.publishCommitted(change);
    return undefined;
  };
}
