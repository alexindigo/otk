// SPDX-License-Identifier: LGPL-3.0-only
import {
  type BranchHistory,
  commandFailureFacts,
  type CommandHub,
  createNoticeCenter,
  type Disclosures,
  type EntityStateStore,
  type EntryChanges,
  LOCAL_SIDECAR,
  type Note,
  noteServerNotice,
  NOTICE_DISMISS,
  noticeCause,
  noticeTarget,
  notificationFailure,
  NotificationHub,
  notificationPolicy,
  NotificationTriggers,
  oldestPermission,
  operationFailure,
  operationFailureNote,
  type OperationReport,
  type OperationReportPort,
  permissionNoteDetail,
  presentedOnScreen,
  reportOperationDiagnostic,
  requestIdle,
  requestVisible,
  type Selection,
  type SendNotice,
  SERVER_DISMISS_OUTAGE,
  serverNote,
  type ServerResources,
  type SidecarConnection,
  type SidecarState,
  storageFailureNote,
  trackedOperationReport,
} from "@otk/client";
import {
  allowOnceOption,
  type FailureFacts,
  type IndexEntry,
  type Preferences,
  type ServerFrame,
} from "@otk/protocol";
import { attentionBadge } from "../features/notify/badge.ts";
import { registerOsChannel } from "../features/notify/os.ts";
import { registerSoundChannel } from "../features/notify/sound.ts";
import { registerToastChannel } from "../features/notify/toast.ts";

/** Checkpoint restoration may report before the delivery owner is attached. */
export function operationReportsDuringStartup() {
  const pending = new Map<OperationReport, { retire?: () => void }>();
  let publish: OperationReportPort | undefined;
  const report: OperationReportPort = (value) => {
    if (publish) return publish(value);
    const item: { retire?: () => void } = {};
    pending.set(value, item);
    return () => {
      pending.delete(value);
      item.retire?.();
    };
  };
  return {
    report,
    attach(deliver: OperationReportPort) {
      publish = deliver;
      for (const [value, item] of pending) {
        item.retire = deliver(value) || undefined;
      }
      pending.clear();
    },
  };
}

/** Retain delivery receipts, not a second copy of server continuity. */
export function serverNotifications(hub: NotificationHub) {
  const published = new Map<string, Note>();
  const remove = (id: string) => {
    const previous = published.get(id);
    if (!previous) return;
    published.delete(id);
    hub.retract(previous.id);
  };
  return {
    remove,
    update(list: readonly Pick<SidecarState, "id" | "label" | "continuity">[]) {
      const present = new Set<string>();
      for (const sidecar of list) {
        const { id } = sidecar;
        const note = serverNote(sidecar, id === LOCAL_SIDECAR);
        if (!note) continue;
        present.add(id);
        const previous = published.get(id);
        if (previous && previous.dismissalKey === note.dismissalKey) {
          if (
            previous.title === note.title && previous.body === note.body &&
            JSON.stringify(noteServerNotice(previous)) ===
              JSON.stringify(noteServerNotice(note))
          ) {
            continue;
          }
          const next = hub.replace(previous, note);
          if (next) published.set(id, next);
        } else published.set(id, hub.publish(note));
      }
      for (const id of published.keys()) {
        if (!present.has(id)) remove(id);
      }
    },
  };
}

/** The application selects channels and supplies live host/selection/RPC ports. */
export function applicationNotifications(input: {
  commands: CommandHub;
  disclosures?: Disclosures;
  prefs(): Preferences;
  selection(): Selection | undefined;
  viewing(): boolean;
  transcript?(): boolean;
  connection(sidecar: string): SidecarConnection;
  entry(sidecar: string, session: string): IndexEntry | undefined;
  observeEntries(
    sidecar: string,
    listener: (changes: EntryChanges) => void,
  ): () => void;
  entities(sidecar: string): EntityStateStore;
  locate?: ServerResources["notificationLocation"];
  revealRecord?(target: Selection, messageID: string): Promise<void>;
  branches?: BranchHistory;
}) {
  const context = () => {
    const selected = input.selection();
    return {
      focused: document.hasFocus(),
      visible: document.visibilityState === "visible",
      prefs: input.prefs(),
      open: selected && input.viewing() && input.transcript?.() !== false
        ? { sidecar: selected.sidecarId, session: selected.sessionID }
        : undefined,
      requests: selected && input.viewing()
        ? { sidecar: selected.sidecarId, session: selected.sessionID }
        : undefined,
      lookup: input.entry,
    };
  };
  const receiptsByOccurrence = new Map<string, Note>();
  const recovery = new Map<string, NonNullable<OperationReport["recover"]>>();
  const localReceipts = new WeakSet<object>();
  // Plan decision 3: the Notice Center decides how many notices a cause is;
  // this adapter is its only delivery.
  const centerNotes = new Map<string, Note>();
  const center = createNoticeCenter({
    deliver(cause, note) {
      const previous = centerNotes.get(cause);
      if (!note) {
        centerNotes.delete(cause);
        if (previous) hub.retract(previous.id);
        return;
      }
      centerNotes.set(
        cause,
        (previous && hub.replace(previous, note)) ?? hub.publish(note),
      );
    },
  });
  const diagnosed = new Set<string>();
  const report: OperationReportPort = (value: OperationReport) => {
    const { cause } = value;
    const object = cause !== null && typeof cause === "object"
      ? cause
      : undefined;
    if (object && localReceipts.has(object) && !value.recover) return;
    const note = operationFailureNote(value);
    if (!note) return;
    const causeKey = noticeCause(value);
    if (causeKey) {
      if (object) localReceipts.add(object);
      const failure = notificationFailure(note)?.value;
      if (failure && !diagnosed.has(failure.diagnosticID)) {
        diagnosed.add(failure.diagnosticID);
        reportOperationDiagnostic(failure, value);
      }
      const decorated = decorate(note, value);
      const where = noticeTarget(decorated);
      return center.raise(causeKey, {
        target: where.key,
        label: where.label,
        revision: value.notice?.revision ?? failure?.diagnosticID ??
          note.dismissalKey ?? note.id,
        note: decorated,
        acknowledged: failure?.facts?.acknowledged === true,
        acknowledge: value.notice?.acknowledge,
        reason: value.notice?.reason,
      });
    }
    const previous = receiptsByOccurrence.get(note.id);
    // The request can publish before its feature owner supplies recovery.
    // Enrich the same delivered receipt; do not create a second notification.
    if (
      previous?.dismissalKey === note.dismissalKey &&
      (!value.recover || recovery.has(note.id))
    ) return;
    if (object) localReceipts.add(object);
    const failure = notificationFailure(note);
    if (failure && !previous) {
      reportOperationDiagnostic(failure.value, value);
    }
    const decorated = decorate(note, value);
    if (value.recover) recovery.set(note.id, value.recover);
    if (value.discard) recovery.set(`${note.id}/discard`, value.discard);
    const dismissAction = value.dismiss && {
      label: "Dismiss notification",
      command: "notification.recover-operation",
      args: `${note.id}/dismiss`,
    };
    if (dismissAction && value.dismiss) {
      recovery.set(dismissAction.args, {
        label: dismissAction.label,
        run: value.dismiss,
      });
    }
    const next = {
      ...decorated,
      dismissAction,
      actions: [
        ...decorated.actions,
        ...(value.recover
          ? [{
            label: value.recover.label,
            command: "notification.recover-operation",
            args: note.id,
          }]
          : []),
        ...(value.discard
          ? [{
            label: value.discard.label,
            command: "notification.recover-operation",
            args: `${note.id}/discard`,
          }]
          : []),
      ],
    };
    const published = (previous && hub.replace(previous, next)) ??
      hub.publish(next);
    receiptsByOccurrence.set(published.id, published);
    return () => {
      if (
        receiptsByOccurrence.get(published.id)?.dismissalKey !==
          published.dismissalKey
      ) {
        return;
      }
      receiptsByOccurrence.delete(published.id);
      recovery.delete(note.id);
      recovery.delete(`${note.id}/discard`);
      recovery.delete(`${note.id}/dismiss`);
      hub.retract(published.id);
    };
  };
  /** Location and the link to a retained record, shared by every notice. */
  function decorate(note: Note, value: OperationReport): Note {
    const target = note.operation;
    const location = target && input.locate?.({
      sidecar: target.sidecarId ?? LOCAL_SIDECAR,
      session: target.sessionID,
    }, target);
    const failure = notificationFailure(note);
    const record = failure?.value.facts?.record;
    const reveal = record && target?.sessionID && input.revealRecord
      ? {
        label: "Show error",
        command: "notification.reveal-record",
        args: {
          sidecarId: target.sidecarId ?? LOCAL_SIDECAR,
          sessionID: target.sessionID,
          messageID: record.messageID,
        },
      }
      : undefined;
    return {
      ...note,
      ...(value.referenceOnly && reveal
        ? { body: failure?.reason, detail: undefined, referenceOnly: true }
        : {}),
      location,
      actions: [...note.actions, ...(reveal ? [reveal] : [])],
    };
  }
  const enrich = (sidecar: string) => {
    center.update((contribution) => {
      const target = contribution.note.operation;
      if (!target || (target.sidecarId ?? LOCAL_SIDECAR) !== sidecar) {
        return contribution;
      }
      const location = input.locate?.(
        { sidecar, session: target.sessionID },
        target,
      );
      if (
        !location ||
        JSON.stringify(location) === JSON.stringify(contribution.note.location)
      ) return contribution;
      return {
        ...contribution,
        label: contribution.label ?? location.session,
        note: { ...contribution.note, location },
      };
    });
    for (const [key, previous] of receiptsByOccurrence) {
      const target = previous.operation;
      if (!target || target.sidecarId !== sidecar || !hub.current(previous)) {
        continue;
      }
      const location = input.locate?.({
        sidecar,
        session: target.sessionID,
      }, target);
      if (
        !location || previous.location?.task && previous.location.session ||
        JSON.stringify(location) === JSON.stringify(previous.location)
      ) continue;
      const next = hub.replace(previous, {
        ...previous,
        location: {
          project: previous.location?.project ?? location.project,
          task: previous.location?.task ?? location.task,
          session: previous.location?.session ?? location.session,
        },
      });
      if (next) receiptsByOccurrence.set(key, next);
    }
  };
  const fail = (error: unknown, facts?: FailureFacts) =>
    report(operationFailure(error, { facts }));
  const target = (sidecarId: string, sessionID: string) => ({
    sidecarId,
    sessionID,
    label: input.entry(sidecarId, sessionID)?.title,
  });
  const hub = new NotificationHub(
    notificationPolicy(context),
    (id, args) => {
      if (id === NOTICE_DISMISS && typeof args === "string") {
        center.dismiss(args);
        return Promise.resolve();
      }
      if (id === "notification.recover-operation" && typeof args === "string") {
        return Promise.resolve(recovery.get(args)?.run());
      }
      if (id === SERVER_DISMISS_OUTAGE) {
        const { sidecarId, since } = args as {
          sidecarId: string;
          since: number;
        };
        input.connection(sidecarId).dismissOutage(since);
        return Promise.resolve();
      }
      if (id === "notification.reveal-record" && input.revealRecord) {
        const { sidecarId, sessionID, messageID } = args as Selection & {
          messageID: string;
        };
        return input.revealRecord({ sidecarId, sessionID }, messageID);
      }
      return input.commands.runNotification(id, args);
    },
    (error, note, action) =>
      fail(error, {
        // The hub froze this originating action before invocation; never look
        // up a replacement command's public wording after it fails.
        ...commandFailureFacts({
          id: action?.command,
          title: action?.label ?? "Running notification action",
        }),
        target: note?.sessionRef
          ? target(note.sessionRef.sidecar, note.sessionRef.session)
          : undefined,
      }),
    input.locate,
  );
  const toast = registerToastChannel(hub, input.disclosures),
    os = registerOsChannel(hub, report),
    sound = registerSoundChannel(hub),
    badge = attentionBadge();
  const sendActions = new Map<string, NonNullable<SendNotice["action"]>>();
  const releaseSendCommand = input.commands.register({
    id: "send.notice.action",
    title: "Send recovery",
    category: "Transcript",
    arguments: { type: "string" },
    enabled: (_ctx, id?: string) => !!id && sendActions.has(id),
    run: (_ctx, id: string) => sendActions.get(id)?.run(),
  });
  const candidates = new Map<string, Note>();
  const receipts = new Map<string, Note>();
  const publish = (incoming: Note, previous?: Note) => {
    if (candidates.get(incoming.id) !== incoming) return;
    const receipt = previous ? receipts.get(incoming.id) : undefined;
    const delivered = previous
      ? receipt && hub.replace(receipt, incoming)
      : hub.publish(incoming);
    if (delivered) receipts.set(incoming.id, delivered);
    const ctx = context();
    if (incoming.dismissOnView !== false && presentedOnScreen(incoming, ctx)) {
      candidates.delete(incoming.id);
      receipts.delete(incoming.id);
      hub.retract(incoming.id);
    }
  };
  const retract = (id: string) => {
    candidates.delete(id);
    receipts.delete(id);
    hub.retract(id);
  };
  const triggers = new NotificationTriggers(
    (incoming, previous) => {
      if (
        incoming.kind === "permission" || incoming.kind === "question" ||
        incoming.kind === "form"
      ) {
        const ref = incoming.sessionRef!;
        const idle = requestIdle(
          input.entry(ref.sidecar, ref.session)?.timeUpdated,
          Date.now(),
        );
        incoming = {
          ...incoming,
          context: idle.lead ? idle : undefined,
        };
      }
      candidates.set(incoming.id, incoming);
      const ref = incoming.sessionRef!;
      if (incoming.kind === "question" || incoming.kind === "form") {
        const kind = incoming.kind;
        const conn = input.connection(ref.sidecar);
        if (!conn.supports(kind === "question" ? "questions" : "forms")) {
          publish(incoming, previous);
          return;
        }
        const lookup = (id: string) => input.entry(ref.sidecar, id);
        const entities = input.entities(ref.sidecar);
        const requests = kind === "question"
          ? conn.attention.questions(ref.session, lookup)
          : conn.attention.forms(ref.session, lookup);
        const ownerOf = (
          request: (typeof requests)[number],
        ): string | undefined =>
          "sessionID" in request
            ? request.sessionID
            : request.owner.kind === "session"
            ? request.owner.sessionID
            : undefined;
        const visible = requests.filter((request) => {
          const ownerID = ownerOf(request);
          return !!ownerID &&
            requestVisible(entities, kind, ownerID, request.id);
        });
        const request = visible.find((request) =>
          incoming.dismissalKey === `${kind}/${request.id}`
        ) ?? visible[0];
        if (!request) {
          if (requests.length > 0) {
            retract(incoming.id);
            return;
          }
          publish(incoming, previous);
          return;
        }
        const idle = requestIdle(
          input.entry(ref.sidecar, ownerOf(request) ?? ref.session)
            ?.timeUpdated,
          Date.now(),
        );
        const enriched = {
          ...incoming,
          dismissalKey: `${kind}/${request.id}`,
          context: idle.lead ? idle : undefined,
        };
        candidates.set(incoming.id, enriched);
        publish(enriched, previous);
        return;
      }
      if (
        incoming.kind !== "permission" ||
        !input.connection(ref.sidecar).supports("permissions")
      ) {
        publish(incoming, previous);
        return;
      }
      // Resolve action ownership before channel delivery. This schedules the input
      // tone once and constructs one OS note, without an enrichment replay.
      void input.connection(ref.sidecar).readPermissions(
        ref.session,
        (id) => input.entry(ref.sidecar, id),
      ).then((requests) => {
        if (candidates.get(incoming.id) !== incoming) return;
        const request = oldestPermission(
          requests.filter((request) =>
            requestVisible(
              input.entities(ref.sidecar),
              "permission",
              request.sessionID,
              request.id,
            ) &&
            (!incoming.dismissalKey ||
              incoming.dismissalKey === `permission/${request.id}`)
          ),
          ref.session,
          (id) => input.entry(ref.sidecar, id),
        );
        if (!request) {
          retract(incoming.id);
          return;
        }
        const idle = requestIdle(
          input.entry(ref.sidecar, request.sessionID)?.timeUpdated,
          Date.now(),
        );
        const option = allowOnceOption(request.options);
        const enriched: Note = {
          ...incoming,
          dismissalKey: `permission/${request.id}`,
          context: idle.lead ? idle : undefined,
          detail: permissionNoteDetail(request),
          actions: option
            ? [...incoming.actions, {
              label: option.label,
              description: idle.resume,
              command: "permission.reply",
              args: {
                sidecarId: ref.sidecar,
                sessionID: request.sessionID,
                requestID: request.id,
                optionId: option.id,
              },
            }]
            : incoming.actions,
        };
        candidates.set(incoming.id, enriched);
        publish(enriched, previous);
      }, (error) => {
        if (candidates.get(incoming.id) !== incoming) return;
        publish(incoming, previous);
        fail(error, {
          action: "permission.list",
          target: target(ref.sidecar, ref.session),
        });
      });
    },
    retract,
    undefined,
    undefined,
    undefined,
  );
  const update = () => {
    os.refresh();
    const ctx = context();
    if (ctx.focused && ctx.visible) {
      hub.retractChannel("os");
      for (const [id, note] of candidates) {
        if (note.dismissOnView !== false && presentedOnScreen(note, ctx)) {
          candidates.delete(id);
          receipts.delete(id);
          hub.retract(id);
        }
      }
      if (ctx.open) hub.viewed(ctx.open.sidecar, ctx.open.session);
    }
    hub.refresh();
  };
  const observed = new Map<string, () => void>();
  const servers = serverNotifications(hub);
  const held = new Map<string, Note>();
  const stopCommands = [
    {
      key: "retry",
      label: "Retry",
      invoke: (target: Selection) => input.branches?.saveCopy(target),
    },
    {
      key: "send",
      label: "Send anyway",
      invoke: (target: Selection) => input.branches?.sendAnyway(target),
    },
    {
      key: "cancel",
      label: "Cancel",
      invoke: (target: Selection) => input.branches?.cancelSend(target),
    },
  ].map(({ key, label, invoke }) =>
    input.commands.register<string>({
      id: `branch.held.${key}`,
      title: label,
      category: "Conversation",
      arguments: { type: "string" },
      enabled: (_context, id) =>
        !!input.branches?.heldChoices().some((attempt) => attempt.id === id),
      run(_context, args) {
        const attempt = input.branches?.heldChoices().find(({ id }) =>
          id === args
        );
        if (attempt) return invoke(attempt.target);
      },
    })
  );
  const updateBranches = () => {
    const choices = input.branches?.heldChoices() ?? [];
    const active = new Set(choices.map(({ id }) => id));
    for (const id of held.keys()) {
      if (active.has(id)) continue;
      hub.retract(`saved-branch/hold/${id}`);
      held.delete(id);
    }
    for (const { id, target, feedback } of choices) {
      if (held.has(id)) continue;
      const note = operationFailureNote(operationFailure(feedback, {
        occurrence: id,
      }));
      if (!note) continue;
      const delivered = hub.publish({
        ...note,
        id: `saved-branch/hold/${id}`,
        title: "Earlier conversation not saved",
        body: "Replacement not sent; your draft is still here.",
        sessionRef: { sidecar: target.sidecarId, session: target.sessionID },
        actions: [
          { label: "Retry", command: "branch.held.retry", args: id },
          { label: "Send anyway", command: "branch.held.send", args: id },
          { label: "Cancel", command: "branch.held.cancel", args: id },
        ],
        dismissAction: {
          label: "Cancel",
          command: "branch.held.cancel",
          args: id,
        },
      });
      if (delivered) held.set(id, delivered);
    }
  };
  const stopBranches = input.branches?.subscribe(updateBranches);
  return {
    hub,
    toast: toast.model,
    badge: badge.update,
    os,
    update,
    report,
    error: fail,
    send(target: Selection, id: string, feedback?: SendNotice) {
      const key = `send/${target.sidecarId}/${target.sessionID}/${id}`;
      sendActions.delete(`${key}/primary`);
      sendActions.delete(`${key}/secondary`);
      if (!feedback) {
        hub.retract(key);
        return;
      }
      const actions = ([["primary", feedback.action], [
        "secondary",
        feedback.secondaryAction,
      ]] as const).flatMap(([slot, action]) => {
        if (!action) return [];
        const args = `${key}/${slot}`;
        sendActions.set(args, action);
        return [{ label: action.label, command: "send.notice.action", args }];
      });
      if (!actions.length) return;
      hub.publish({
        id: key,
        kind: "conflict",
        title: feedback.text,
        dismissOnView: false,
        lifetime: "sticky",
        actions,
      });
    },
    servers: servers.update,
    receive(sidecar: string, frame: ServerFrame) {
      if (!observed.has(sidecar)) {
        const offEntries = input.observeEntries(
          sidecar,
          (changes) => {
            triggers.entriesChanged(sidecar, changes);
            enrich(sidecar);
          },
        );
        const connection = input.connection(sidecar);
        const offRequests = connection.requests
          .observeOperations((state) => {
            if (
              connection.rpc.metadata.get(state.method)?.presentation ===
                "feature-owned"
            ) return;
            const notice = trackedOperationReport(
              state,
              connection.requests,
              sidecar,
            );
            if (notice) report(notice);
          });
        observed.set(sidecar, () => {
          offEntries();
          offRequests();
        });
      }
      if (frame.t === "welcome") {
        triggers.reset(sidecar);
      }
      if (frame.t === "error" && frame.reason !== "client-outdated") {
        fail(frame, {
          actionLabel: "Receiving server update",
          target: { sidecarId: sidecar },
          reason: frame.message || frame.code,
        });
      }
      if (frame.t === "storage") {
        const note = storageFailureNote(sidecar, frame.state);
        if (note) hub.publish(note);
        else hub.retract(`storage/${sidecar}`);
      }
    },
    remove(sidecar: string) {
      center.update((contribution) =>
        (contribution.note.operation?.sidecarId ?? LOCAL_SIDECAR) === sidecar
          ? undefined
          : contribution
      );
      for (const [key, receipt] of receiptsByOccurrence) {
        if (receipt.operation?.sidecarId === sidecar) {
          recovery.delete(key);
          receiptsByOccurrence.delete(key);
        }
      }
      servers.remove(sidecar);
      hub.retract(`storage/${sidecar}`);
      observed.get(sidecar)?.();
      observed.delete(sidecar);
      triggers.reset(sidecar);
      hub.removeSidecar(sidecar);
    },
    start() {
      const stopSound = sound.start();
      globalThis.addEventListener("focus", update);
      globalThis.addEventListener("blur", update);
      document.addEventListener("visibilitychange", update);
      update();
      return () => {
        stopSound();
        globalThis.removeEventListener("focus", update);
        globalThis.removeEventListener("blur", update);
        document.removeEventListener("visibilitychange", update);
      };
    },
    stop() {
      center.update(() => undefined);
      diagnosed.clear();
      receiptsByOccurrence.clear();
      recovery.clear();
      stopBranches?.();
      for (const stop of stopCommands) stop();
      releaseSendCommand();
      sendActions.clear();
      triggers.stop();
      for (const stop of observed.values()) stop();
      observed.clear();
      candidates.clear();
      receipts.clear();
      servers.update([]);
      hub.stop();
      toast.stop();
      os.stop();
      sound.stop();
      badge.stop();
    },
  };
}
