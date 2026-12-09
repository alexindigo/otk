// SPDX-License-Identifier: LGPL-3.0-only
import type {
  FinishChange,
  Finishes,
  ProjectChange,
  ProjectRecord,
  Projects,
  ReceiptKey,
  RequestRecord,
  Requests,
  Seen,
  TaskChange,
  Tasks,
  WriterPublication,
  WriterRegistry,
} from "@otk/store";
import { projectReceipt } from "../features/inbox-receipts.ts";
import { completeLocalTransaction } from "../requests/local-completion.ts";

type ActivityProject = { user: string; directory: string };
type DataShape<T> = T extends object ? { [K in keyof T]: DataShape<T[K]> } : T;
export type ProjectInactiveCompletion = {
  "projects.inactive": {
    input: {
      key: Readonly<ReceiptKey>;
      expectedSeq: number;
      directory: string;
      inactive: boolean;
      reactivate: readonly ActivityProject[];
    };
    result: {
      record: Readonly<RequestRecord>;
      value: DataShape<ProjectRecord>;
      projects: DataShape<ProjectChange>[];
    };
  };
};

export type InboxObserverCommands = {
  "inbox.observeActivity": {
    input: {
      session: string;
      terminal?: number;
      legacy?: { terminal: number; runID: string };
      reopen?: { id: string; closeRevision: number; root: string };
      reactivate: readonly ActivityProject[];
    };
    result: {
      finishes: DataShape<FinishChange>[];
      projects: DataShape<ProjectChange>[];
      tasks: DataShape<TaskChange>[];
    };
  };
} & ProjectInactiveCompletion;

export function inboxObserverRegistry(
  projects: Projects,
  tasks: Tasks,
  seen: Seen,
  finishes: Finishes,
  requests: Requests,
  now: () => number = Date.now,
): WriterRegistry<InboxObserverCommands> {
  return {
    "inbox.observeActivity": function observeInboxActivity(input, tx) {
      if (input.legacy) {
        seen.bindLegacyTerminal(
          input.session,
          input.legacy.terminal,
          input.legacy.runID,
          tx,
        );
      }
      const terminal = input.terminal;
      const advanced = terminal !== undefined &&
        terminal > finishes.token(input.session);
      if (advanced) finishes.observe(input.session, terminal, tx);
      if (input.reopen) {
        const { id, closeRevision, root } = input.reopen;
        const [task] = tasks.getMany([id]);
        if (
          task?.closed && task.closeRevision === closeRevision &&
          tasks.owner(root) === id
        ) {
          tasks.reopen(id, closeRevision, input.session, tx);
        }
      }
      for (const { user, directory } of input.reactivate) {
        projects.reactivate(user, directory, tx);
      }
      return {
        finishes: advanced
          ? [{ session: input.session, time: terminal, terminal }]
          : [],
        projects: projects.pendingChanges(tx),
        tasks: tasks.pendingChanges(tx),
      };
    },
    "projects.inactive": function completeProjectInactive(input, tx) {
      const user = input.key.principal;
      const completed = completeLocalTransaction(
        tx,
        function setInactive(scope) {
          if (!projects.find(user, input.directory)) {
            projects.discover(input.directory, scope);
            projects.materialize(user, scope);
          }
          projects.inactive(user, input.directory, input.inactive, scope);
          for (const p of input.reactivate) {
            projects.reactivate(p.user, p.directory, scope);
          }
          return projects.get(user, input.directory);
        },
        projectReceipt.encode,
        projectReceipt.validate,
        (patch, scope) => {
          const record = requests.transition(input.key, input.expectedSeq, {
            ...patch,
            updated_at: now(),
          }, scope);
          if (
            record.method !== "projects.inactive" ||
            record.execution !== "local"
          ) {
            throw new Error("Receipt does not match inactive project");
          }
          return record;
        },
      );
      return { ...completed, projects: projects.pendingChanges(tx) };
    },
  };
}

export function inboxObserverAcks(
  projects: Projects,
  tasks: Tasks,
  finishes: Finishes,
) {
  return function applyInboxObserverAck(
    publication: WriterPublication<InboxObserverCommands>,
  ): undefined {
    if (publication.name === "inbox.observeActivity") {
      for (const change of publication.value.finishes) {
        finishes.publishCommitted(change.session, change.time);
      }
    }
    for (const change of publication.value.projects) {
      projects.publishCommitted(change);
    }
    if (publication.name === "inbox.observeActivity") {
      for (const change of publication.value.tasks) {
        tasks.publishCommitted(change);
      }
    }
    return undefined;
  };
}
