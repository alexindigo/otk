// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ClientSession,
  type ClientTabs,
  createLiveWork,
  entityFacts,
  formsWithoutQuestion,
  lamp,
  liveWork as entityLiveWork,
  loadHistory,
  oldestPermission,
  requestVisible,
  type Selection,
  type ServerResources,
  type SessionActions,
  sessionEvidence,
  sessionFactMetadata,
  sessionShells,
  surfaceRequest,
  terminalBoxFor,
} from "@otk/client";
import {
  derivedValue,
  entityKey,
  type FormRequest,
  instanceLabel,
  type PermissionRequest,
  type Preferences,
  type QuestionRequest,
} from "@otk/protocol";
import { createMemo } from "solid-js";
import type { SessionPorts } from "../registries/session.tsx";
import { solidState } from "../state/binding.ts";
import { bindRequestResponse } from "../components/request-response.ts";

/** Plain binding: capture identity once, delegate every live read and intent. */
export function sessionPorts(o: {
  target: Selection;
  resources: ServerResources;
  actions: SessionActions;
  session: ClientSession;
  guard: { mark(owner: string, dirty: boolean, input?: string): void };
  prefs(): Preferences;
  choosePermissionAuto(
    target: Selection,
    choice: boolean | null,
  ): Promise<void>;
  liveClock?: SessionPorts["liveClock"];
  tabs?(): ClientTabs | undefined;
  mountDraftImageComposer?: SessionPorts["mountDraftImageComposer"];
}): SessionPorts {
  const target = { ...o.target }, { resources, actions, session } = o;
  const connection = resources.sidecars.connection(target.sidecarId);
  const approvals = resources.approvals(target.sidecarId);
  const entities = () => resources.inbox(target.sidecarId).entities;
  const sessionKey = entityKey("session", target.sessionID);
  const shells = () => sessionShells(entities(), sessionKey);
  const rpc = actions.rpc(target);
  const entry = (id: string) => resources.entry(target.sidecarId, id);
  const permissions = bindRequestResponse(() => {
    void session.state.content;
    return connection.attention.permissions(target.sessionID, entry, true);
  }, (listener) => connection.attention.subscribe(listener));
  const transport = () => resources.connected(target.sidecarId);
  const ready = ({ sessionID }: { sessionID: string }) =>
    resources.linked(target.sidecarId, sessionID);
  const sending =
    (kind: "permission" | "question" | "form") => ({ id }: { id: string }) =>
      connection.attention.get(kind, id)?.response?.state === "sending";
  const visiblePermission = (request: PermissionRequest) =>
    requestVisible(entities(), "permission", request.sessionID, request.id);
  const visibleQuestion = (request: QuestionRequest) =>
    requestVisible(entities(), "question", request.sessionID, request.id);
  const visibleForm = (request: FormRequest) => {
    if (request.owner.kind !== "session") return false;
    if (connection.attention.get("form", request.id)?.form?.fresh === false) {
      return undefined;
    }
    return requestVisible(
      entities(),
      "form",
      request.owner.sessionID,
      request.id,
    );
  };
  const emptyDock = {};
  const permissionDock = createMemo((previous?: {
    request?: PermissionRequest;
    held?: PermissionRequest;
  }): { request?: PermissionRequest; held?: PermissionRequest } => {
    const request = oldestPermission(
      surfaceRequest(
        permissions(),
        previous?.request,
        transport(),
        ready,
        visiblePermission,
        ({ id }) => connection.attention.draft("permission", id) !== undefined,
        sending("permission"),
      ),
      target.sessionID,
      entry,
    );
    if (request) return previous?.request === request ? previous : { request };
    const held = previous?.request ?? previous?.held;
    if (
      !held || !resources.linked(target.sidecarId, held.sessionID) ||
      connection.attention.get("permission", held.id)?.dismissed
    ) {
      return emptyDock;
    }
    const evidence = sessionEvidence(
      entities(),
      entityKey("session", held.sessionID),
    );
    // The native tombstone can precede the inbox phase. Never keep controls
    // actionable during that gap, but do not collapse their layout either.
    if (
      evidence?.permissionSlotHeld ||
      evidence?.requests?.permissions.some(({ id }) => id === held.id)
    ) {
      return previous?.held === held ? previous : { held };
    }
    return emptyDock;
  });
  const pendingQuestions = bindRequestResponse(() => {
    void session.state.content;
    return connection.attention.questions(target.sessionID, entry, true);
  }, (listener) => connection.attention.subscribe(listener));
  const questions = createMemo((previous: QuestionRequest[] = []) =>
    surfaceRequest(
      pendingQuestions(),
      previous[0],
      transport(),
      ready,
      visibleQuestion,
      ({ id }) => connection.attention.draft("question", id) !== undefined,
      sending("question"),
    )
  );
  const pendingForms = bindRequestResponse(() => {
    void session.state.content;
    return connection.attention.forms(target.sessionID, entry, true);
  }, (listener) => connection.attention.subscribe(listener));
  const forms = createMemo((previous: FormRequest[] = []) =>
    surfaceRequest(
      formsWithoutQuestion(pendingForms(), pendingQuestions()),
      previous[0],
      transport(),
      (request) =>
        request.owner.kind === "session" &&
        resources.linked(target.sidecarId, request.owner.sessionID),
      visibleForm,
      ({ id }) => connection.attention.draft("form", id) !== undefined,
      sending("form"),
    )
  );
  const liveWork = createLiveWork({
    items: () => [
      ...(entityLiveWork(entities(), sessionKey) ?? []).flatMap((item) =>
        item.kind === "helper"
          ? [{
            ...item,
            kind: item.kind,
            sessionID: item.id,
            label: derivedValue(
              resources.entry(target.sidecarId, item.id)?.digest.last,
            )?.agent ?? item.label,
          }]
          : []
      ),
      ...(shells()?.items ?? []).map((item) => ({
        ...item,
        kind: "shell" as const,
        sessionID: target.sessionID,
      })),
    ],
    stopHelper: () =>
      resources.advertised(target.sidecarId, "prompt", target.sessionID)
        ? (id) => actions.abort({ ...target, sessionID: id })
        : undefined,
    stopShell: () =>
      resources.advertised(
          target.sidecarId,
          "shell.terminate",
          target.sessionID,
        )
        ? async (shellID) => {
          await rpc("shell.terminate", {
            sessionID: target.sessionID,
            shellID,
          });
        }
        : undefined,
  });
  return {
    liveClock: o.liveClock,
    supports: (c) =>
      c === "history"
        ? resources.anyAdvertised(c)
        : resources.declares(target.sidecarId, c, target.sessionID),
    rpc,
    connectionKey: () => resources.connectionKey(target.sidecarId),
    connected: () => resources.linked(target.sidecarId, target.sessionID),
    requestConnected: transport,
    onToolCompleted: (listener) => session.onToolCompleted(target, listener),
    get modelCatalog() {
      return session.models;
    },
    get directoryCatalog() {
      return session.directoryCatalog;
    },
    activeDirectoryCatalog: () => session.directoryCatalog,
    get frecencyCatalog() {
      return session.frecencyCatalog;
    },
    bumpFrecency: (path) =>
      rpc("frecency.bump", { sessionID: target.sessionID, path }),
    permissionPolicy() {
      const family = actions.family(target);
      const sessionID = family.rootID ?? family.sessionID;
      if (!approvals.policyReady(sessionID)) return;
      const title = sessionID === target.sessionID
        ? undefined
        : resources.entry(target.sidecarId, sessionID)?.title;
      return {
        ...approvals.policy(sessionID),
        ready: true,
        scope: title
          ? `${title} and its helpers`
          : "this session and its helpers",
        onChoose: (choice) =>
          o.choosePermissionAuto(
            { sidecarId: target.sidecarId, sessionID },
            choice,
          ),
      };
    },
    feedback: connection.rpc.feedback(target.sessionID),
    sessionID: () => target.sessionID,
    mountDraftImageComposer: o.mountDraftImageComposer,
    composerTarget: () => {
      const title =
        resources.entry(target.sidecarId, target.sessionID)?.title ??
          (session.state.info?.id === target.sessionID
            ? session.state.info.title
            : target.sessionID);
      const task = o.tabs?.()?.taskFor(target.sessionID);
      return {
        task: task && task.name !== title ? task.name : undefined,
        session: title,
      };
    },
    failureTarget: () => ({
      ...target,
      label: resources.entry(target.sidecarId, target.sessionID)?.title,
    }),
    failureExecutionName: () => {
      const entry = resources.entry(target.sidecarId, target.sessionID);
      if (!entry?.owner) return;
      return resources.programs(target.sidecarId).profile(entry.owner)
        ?.templateLabel ??
        (entry.owner === "host"
          ? instanceLabel({ id: entry.owner, kind: "host" })
          : undefined);
    },
    directory: () => actions.directory(target),
    entry: (id) => resources.entry(target.sidecarId, id),
    entities,
    retainSessionReference: (id) =>
      resources.retainSessionReference(target.sidecarId, id),
    entityFacts: (identity) =>
      entityFacts(identity, {
        entities: entities(),
        session: (id) =>
          sessionFactMetadata(resources.entry(target.sidecarId, id)),
      }),
    status: (id) => lamp(entities(), entityKey("session", id)),
    location: (id) => actions.location(target, id),
    liveWork,
    ledger: actions.ledger(target),
    shells,
    terminalBox: () => terminalBoxFor(connection, target.sessionID, solidState),
    trail: () => o.tabs?.()?.trail(),
    stopHelper: (id) => actions.abort({ ...target, sessionID: id }),
    clearFinished: (task) =>
      resources.inbox(target.sidecarId).clearAttention({
        scope: "helpers",
        task,
      }),
    requests: connection.attention,
    replyPermission: (input) =>
      actions.permission({ ...input, sidecarId: target.sidecarId }),
    replyQuestion: (input) => actions.question(input),
    replyForm: (input) =>
      actions.form({
        ...input,
        sidecarId: target.sidecarId,
        sessionID: target.sessionID,
      }),
    questionResponse: (id) => connection.attention.questionResponse(id),
    observeQuestionResponse(listener) {
      return connection.attention.subscribe(listener);
    },
    permissions,
    permissionRecovery: () => {
      void session.state.content;
      return connection.attention.permissionRecovery(target.sessionID);
    },
    permissionVisible: visiblePermission,
    permissionDock,
    questions,
    forms,
    prefs: o.prefs,
    dirty: (owner, dirty, input) => o.guard.mark(owner, dirty, input),
    act: (action) => actions.act(target, action),
    send: (input, origin, capture) =>
      actions.send(target, input, origin, capture),
    history: () => loadHistory(resources.historySources()),
    attachments: (parts) => actions.attachments(parts, target.sidecarId),
    compact: (model) => actions.compact(target, model),
  };
}
