// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ClientSession,
  type ClientTabs,
  createLiveWork,
  entityFacts,
  lamp,
  liveWork as entityLiveWork,
  loadHistory,
  nextPermissionDock,
  nextQuestionSurface,
  type PermissionDockState,
  permissionVisible,
  requestDockFacts,
  type Selection,
  type ServerResources,
  type SessionActions,
  sessionFactMetadata,
  sessionShells,
  terminalBoxFor,
} from "@otk/client";
import {
  belongsToSession,
  derivedValue,
  entityKey,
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
  const visiblePermission = (request: PermissionRequest) =>
    permissionVisible(entities(), request.sessionID, request.id);
  const permissionDock = createMemo((previous?: PermissionDockState) =>
    nextPermissionDock(
      previous,
      requestDockFacts(
        resources,
        target,
        connection.attention,
        permissions(),
      ),
    )
  );
  const pendingQuestions = bindRequestResponse(() => {
    void session.state.content;
    return connection.attention.questions(target.sessionID, entry, true);
  }, (listener) => connection.attention.subscribe(listener));
  const questions = createMemo((previous?: QuestionRequest[]) =>
    nextQuestionSurface(
      previous,
      requestDockFacts(
        resources,
        target,
        connection.attention,
        pendingQuestions(),
      ),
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
    pluginControls: () =>
      resources.plugins(target.sidecarId).controls(target.sessionID).map((
        control,
      ) => ({
        ...control,
        available: resources.connected(target.sidecarId),
        onChoose: (on: boolean) =>
          resources.plugins(target.sidecarId).chooseControl({
            source: control.source,
            pluginId: control.pluginId,
            controlId: control.controlId,
            sessionID: target.sessionID,
            on,
          }),
      })),
    sessionID: () => target.sessionID,
    mountDraftImageComposer: o.mountDraftImageComposer,
    composerTarget: () => {
      const title =
        resources.sessionTitle?.(target.sidecarId, target.sessionID) ??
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
      label: resources.sessionTitle?.(target.sidecarId, target.sessionID),
    }),
    failureExecutionName: () => {
      const owner =
        resources.entry(target.sidecarId, target.sessionID)?.owner ??
          session.state.info?.owner;
      if (!owner) return;
      return resources.programs(target.sidecarId).profile(owner)
        ?.templateLabel ??
        (owner === "host"
          ? instanceLabel({ id: owner, kind: "host" })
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
    forms: () =>
      resources.forms(target.sidecarId).filter((f) =>
        !connection.attention.get("form", f.id)?.dismissed &&
        f.owner.kind === "session" &&
        f.presentation !== "question" &&
        !session.state.content.questions.some((question) =>
          question.id === f.id
        ) &&
        belongsToSession(
          f.owner.sessionID,
          target.sessionID,
          (id) => resources.entry(target.sidecarId, id),
        )
      ),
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
