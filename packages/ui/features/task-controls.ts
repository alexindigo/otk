// SPDX-License-Identifier: LGPL-3.0-only
import type { ClientTabs, CommandHub, TaskActions } from "@otk/client";
import type { FailureFacts, TaskRecord } from "@otk/protocol";

export function chooseSessionTask(input: {
  source?: string;
  sessionID: string;
  title: string;
  destination: { kind: "task"; id: string } | { kind: "discovered" } | {
    kind: "new";
  };
  actions: Partial<Pick<TaskActions, "move" | "addToNewTask" | "addToTask">>;
  signal: AbortSignal;
  follow(task: TaskRecord | null): void | Promise<void>;
}): Promise<void> {
  const { source, sessionID, destination, actions, title } = input;
  const result = source
    ? actions.move?.({
      id: source,
      sessionID,
      destination: destination.kind === "new"
        ? { ...destination, name: title }
        : destination,
    })
    : destination.kind === "new"
    ? actions.addToNewTask?.(sessionID, title)
    : destination.kind === "task"
    ? actions.addToTask?.(sessionID, destination.id)
    : undefined;
  return Promise.resolve(result).then((task) => {
    if (input.signal.aborted) return;
    return input.follow(task ?? null);
  });
}

/** Task control handlers outlive any particular menu or button presentation. */
export function createTaskControls(ports: {
  commands: Pick<CommandHub, "run">;
  reportOperation?(
    cause: unknown,
    facts: FailureFacts,
    options: { taskID?: string },
  ): void;
  signal: AbortSignal;
  actions(): Pick<
    TaskActions,
    "create" | "rename" | "reorder" | "close" | "add"
  >;
  model(): ClientTabs;
  tasks(): readonly TaskRecord[];
  project?(): { sidecarId: string; directory: string };
  onEmpty(): boolean;
  onOpen?(sessionID: string): boolean | Promise<boolean> | undefined;
  onCreateDraftTask?(name: string): void;
  onRenameDraft?(draftID: string, name: string): boolean;
  onDiscardDraft?(draftID: string): Promise<boolean>;
}) {
  return {
    run(
      action: Promise<unknown>,
      actionLabel: string,
      taskID?: string,
      sessionID?: string,
    ) {
      const project = ports.project?.();
      const target = project && { ...project, sessionID };
      void action.catch((cause) =>
        ports.reportOperation?.(cause, { actionLabel, target }, { taskID })
      );
    },
    pin: (id: string) => ports.model().pin(id),
    rename(task?: TaskRecord, draft?: { id: string; name: string }) {
      const actions = ports.actions(),
        model = ports.model(),
        signal = ports.signal;
      return ports.commands.run("dialog.open", {
        id: "task-name",
        input: {
          key: ports.project
            ? JSON.stringify([ports.project(), draft?.id ?? task?.id])
            : undefined,
          name: draft?.name ?? task?.name,
          save: async (name: string) => {
            if (draft) {
              ports.onRenameDraft?.(draft.id, name);
            } else if (task) {
              await actions.rename(task.id, name);
            } else if (ports.onCreateDraftTask) {
              ports.onCreateDraftTask(name);
            } else {
              const created = await actions.create(name);
              if (
                !signal.aborted && ports.model() === model &&
                await model.taskReady(created.id, signal) &&
                !signal.aborted &&
                ports.model() === model && (created.sessions[0]
                  ? await ports.onOpen?.(created.sessions[0])
                  : ports.onEmpty())
              ) {
                if (!created.sessions[0]) {
                  model.select({ kind: "task", id: created.id });
                }
              }
            }
          },
        },
      });
    },
    async move(input: { task: TaskRecord; delta: number }) {
      const ids = ports.tasks().filter((t) =>
          t.directory === input.task.directory
        ).map((t) => t.id),
        from = ids.indexOf(input.task.id),
        to = from + input.delta;
      if (to < 0 || to >= ids.length) return;
      [ids[from], ids[to]] = [ids[to], ids[from]];
      await ports.actions().reorder(ids);
    },
    close: (id: string, isDraft = false) =>
      isDraft && ports.onDiscardDraft
        ? ports.onDiscardDraft(id).then(() => {})
        : ports.actions().close(id),
    add: (input: { task: TaskRecord; sessionID: string }) =>
      ports.actions().add(input.task, input.sessionID),
  };
}
