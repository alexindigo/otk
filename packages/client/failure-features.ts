// SPDX-License-Identifier: LGPL-3.0-only
import {
  isCancellation,
  operationFailureDetail,
  randomID,
  REQUEST_WINDOW_EXPIRED_FACTS,
} from "@otk/protocol";
import {
  contextualFailure,
  failureFeedback,
  failureOccurrence,
  type FailurePlacement,
  type FailurePresentation,
  FailurePresenter,
  type Feedback,
  FeedbackFailure,
  type FeedbackOwner,
  GENERIC_FAILURE_REASON,
  inheritFailureOccurrence,
  localFailureCause,
  sameView,
  unconfirmedHeading,
} from "./failures.ts";
import type {
  FailureFacts,
  FailureTarget,
  PublicFailure,
  RequestMetadataRegistry,
  SessionErrorState,
} from "@otk/protocol";
import {
  createRequestMetadata,
  MAX_SESSION_TITLE,
  MAX_UPLOAD_BYTES,
  publicFailureReason,
} from "@otk/protocol";
import { hashFor, type Selection } from "./session.ts";
import type { TranscriptState } from "./transcript.ts";
import { sessionTitle } from "./session-title.ts";
import { projectHash } from "./project-navigation.ts";
import { folderName } from "./project-names.ts";
import type { Note } from "./notifications.ts";
import type { PendingCreationTarget } from "./task-navigation.ts";
import { localFailure, RequestFailure, RequestReleased } from "./failures.ts";
import type { OperationState, RequestTracker } from "./requests.ts";
import { bootstrapRequestMetadata } from "./bootstrap-request-metadata.ts";

/** Shipped failure vocabulary. The reusable presenter itself has no feature list. */
export function createFailurePresenter(): FailurePresenter {
  const metadata = createRequestMetadata();
  for (
    const [method, description] of Object.entries(bootstrapRequestMetadata)
  ) {
    metadata.register(method, description);
  }
  const presenter = new FailurePresenter({
    action: (key) => metadata.get(key)?.pending,
    target: (target) => ({
      label: target.sessionID
        ? sessionTitle(target.sessionID, target.label)
        : target.directory
        ? target.label || folderName(target.directory)
        : target.label || "OTK",
      href: target.sessionID
        ? hashFor({
          sidecarId: target.sidecarId ?? "local",
          sessionID: target.sessionID,
        })
        : target.directory
        ? projectHash({
          sidecarId: target.sidecarId ?? "local",
          directory: target.directory,
        })
        : undefined,
    }),
  });
  presenter.register(
    "native.unknown",
    () => ({ kind: "pending", text: "Checking whether this finished" }),
  );
  presenter.register("queued-messages.unsupported", (notice) => ({
    kind: "info",
    text: notice.facts?.reason ??
      "This feature isn't available on this server.",
  }));
  presenter.register("revert.permanence", () => ({
    kind: "info",
    text: "Sending makes the revert permanent",
  }));
  presenter.register(
    "storage.recovered",
    () => ({
      kind: "info",
      text: "Observation was interrupted; current state is being refreshed.",
    }),
  );
  const contribute = (codes: string[], text: string, field?: string) => {
    for (const code of codes) {
      presenter.register(code, () => ({ kind: "error", text, field }));
    }
  };
  contribute(
    ["credentials", "auth.credentials", "auth.invalid"],
    "Check your username and password",
    "password",
  );
  contribute(
    ["session.busy", "busy"],
    "This session is working. Try again when it finishes",
  );
  contribute(
    ["session.missing", "session.not-found", "session.deleted"],
    "This session is no longer available",
  );
  contribute(
    ["message.missing", "message.not-found"],
    "This message is no longer available",
  );
  contribute(
    ["request.missing", "request.not-found"],
    "This request is no longer available",
  );
  contribute(
    ["attachment", "attachment.unreadable", "attachment.invalid"],
    "An attachment cannot be read. Restore access or remove it before sending",
  );
  contribute(
    ["attachment.upload-size"],
    `Each upload must be ${MAX_UPLOAD_BYTES / 1024 / 1024} MiB or smaller`,
  );
  contribute(
    ["session.title"],
    `Use a session title of 1–${MAX_SESSION_TITLE} characters`,
    "title",
  );
  contribute(
    ["request.conflict"],
    "This action changed while it was pending. Review the current values",
  );
  contribute(
    ["request.expired"],
    REQUEST_WINDOW_EXPIRED_FACTS.reason,
  );
  contribute(
    ["request.capacity"],
    "The server is busy. Try again when pending work finishes",
  );
  return presenter;
}
const shipped = createFailurePresenter();
/** Snapshot the invoking owner's public wording separately from its opaque ID. */
export function commandFailureFacts(
  command: { readonly id?: string; readonly title?: string },
): FailureFacts {
  return {
    ...(command.id ? { action: command.id } : {}),
    ...(command.title?.trim() ? { actionLabel: command.title } : {}),
  };
}
export type FailureValue = Feedback | "";
export function failureValue(
  cause: unknown,
  context?: FailureFacts,
): FailureValue {
  return actionFeedback(cause, context) ?? "";
}
/** The attachment is the failed subject, not the session that contains it. */
export function attachmentFailure(cause: unknown, name: string): FailureValue {
  const facts = { actionLabel: "Reading attachment", target: { label: name } };
  return typeof cause === "string"
    ? errorFeedback(cause, facts) ?? ""
    : failureValue(cause, facts);
}
/** Inline input guidance is not an operation failure or a diagnostic. */
export function validationFeedback(text: string): Feedback {
  return { kind: "error", text };
}

/** A feature-authored validation reason or an already-owned failure value. */
export function errorFeedback(
  value: string | Feedback | undefined,
  context?: FailureFacts,
  occurrenceSource?: object,
): Feedback | undefined {
  if (!value) return;
  if (typeof value !== "string" && (value.kind !== "error" || value.failure)) {
    return value;
  }
  const text = typeof value === "string" ? value : value.text;
  const raw: PublicFailure = {
    code: "action.validation",
    retry: "new-intent",
    diagnosticID: typeof value === "string"
      ? "validation"
      : value.diagnosticID ?? "validation",
    facts: { ...context, reason: text },
  };
  const source = occurrenceSource ?? (typeof value === "string" ? raw : value);
  const described = shipped.describe(inheritFailureOccurrence(source, raw));
  return typeof value === "string"
    ? described
    : { ...value, failure: described.failure };
}
/** Error-only ports carry the original structured failure, not its rendered text. */
export function feedbackError(value: Feedback): RequestFailure {
  return new RequestFailure(
    value.failure?.value ??
      {
        code: "action.local",
        retry: "new-intent",
        diagnosticID: value.diagnosticID ?? randomID(),
        facts: { reason: value.text },
      },
  );
}

/** Safe bridge for existing text-only resource ports; never reads exception prose. */
export function failureText(cause: unknown): string {
  return actionFeedback(cause)?.text ?? "";
}
export function actionFeedback(
  cause: unknown,
  context?: FailureFacts,
): Feedback | undefined {
  if (isFeedback(cause)) return cause;
  return failureFeedback(
    cause,
    shipped,
    (id, error) => console.error("Action diagnostic", id, error),
    context,
  );
}
export function isFeedback(value: unknown): value is Feedback {
  return !!value && typeof value === "object" && "kind" in value &&
    "text" in value;
}
declare const operationReport: unique symbol;
type OperationReportOptions = {
  /** A retained record owns the full detail; publish only its reason and link. */
  referenceOnly?: boolean;
  readonly facts?: FailureFacts;
  /** Feature copy used only after public reasons and contributions are exhausted. */
  readonly fallbackReason?: { failed: string; unconfirmed: string };
  readonly occurrence?: string;
  readonly taskID?: string;
  readonly pendingCreation?: PendingCreationTarget;
  readonly severity?: "recovery" | "quiet";
  readonly recover?: { readonly label: string; run(): void | Promise<void> };
  readonly discard?: { readonly label: string; run(): void | Promise<void> };
  readonly dismiss?: () => void;
  /** The owner's cause for this report (plan decision 3): one notice per
   * cause, and a dismissal stored on the cause against `revision`. */
  readonly notice?: {
    readonly cause: string;
    readonly revision?: string;
    readonly acknowledge?: () => void;
    /** The reason agreeing with how many targets the notice is about. */
    readonly reason?: (count: number) => string;
  };
};
type OperationNoticeKind = "conflict" | "warning" | "info" | "error";
/** A producer submits facts, not a delivery. Only the notification owner
 * converts this capability to a card. */
export type OperationReport =
  & OperationReportOptions
  & {
    readonly [operationReport]: true;
    readonly cause: unknown;
    readonly group?: true;
  }
  & (
    | { readonly kind: "failure"; readonly title?: never }
    | { readonly kind: OperationNoticeKind; readonly title: string }
    | { readonly kind: "warning"; readonly title?: never }
  );
export type OperationReportPort = (
  report: OperationReport,
) => void | (() => void);

export function operationNotice(
  kind: OperationNoticeKind,
  title: string,
  input: OperationReportOptions & { cause?: unknown } = {},
): OperationReport {
  const { cause, occurrence, ...options } = input;
  return {
    ...options,
    cause,
    occurrence: occurrence ?? (cause === undefined ? randomID() : undefined),
    kind,
    title,
  } as OperationReport;
}

/** Shared catches also receive classified refusals and indeterminate receipts. */
export function operationFailure(
  cause: unknown,
  input: OperationReportOptions & { group?: true } = {},
): OperationReport {
  const feedback = cause instanceof FeedbackFailure ? cause.feedback : cause;
  const failure = cause instanceof RequestFailure
    ? cause.failure
    : isFeedback(feedback)
    ? feedback.failure?.value
    : undefined;
  if (failure?.code === "project.conflict") {
    return operationNotice("conflict", "Project settings changed elsewhere", {
      ...input,
      cause,
      occurrence: input.occurrence ?? failure.diagnosticID,
    });
  }
  if (failure?.code === "request.conflict") {
    return operationNotice("conflict", "Request conflict", {
      ...input,
      cause,
      occurrence: input.occurrence ?? failure.diagnosticID,
    });
  }
  const outcome = failure?.facts?.outcome ?? input.facts?.outcome;
  if (
    outcome === "unknown" || outcome === "unavailable" ||
    failure?.code === "native.unknown"
  ) return { ...input, cause, kind: "warning" } as OperationReport;
  return { ...input, cause, kind: "failure" } as OperationReport;
}

/** The shell knows the preference key; this owner supplies its public copy. */
export function preferenceFailure(
  key: string | undefined,
  cause: unknown,
): OperationReport {
  const favorite = key === "models.favourite";
  return operationFailure(cause, {
    facts: {
      action: "prefs.set",
      actionLabel: "Saving preferences",
      ...(key && { target: { label: favorite ? "Favorite models" : key } }),
    },
    ...(favorite && {
      fallbackReason: {
        failed: "Couldn't save the favorite.",
        unconfirmed: "Couldn't confirm whether the favorite was saved.",
      },
    }),
  });
}

function operationFallbackReason(
  report: OperationReport,
  preference: boolean,
  unconfirmed: boolean,
): string {
  if (report.fallbackReason) {
    return report.fallbackReason[unconfirmed ? "unconfirmed" : "failed"];
  }
  if (preference) {
    return unconfirmed
      ? "Couldn't confirm whether the preferences were saved."
      : "Couldn't save the preferences.";
  }
  return unconfirmed
    ? "OTK couldn't confirm whether this action finished."
    : "OTK couldn't complete this action.";
}

/** Project a tracked failure without replaying a dismissed legacy send. */
export function trackedOperationReport(
  state: Readonly<OperationState>,
  tracker: Pick<RequestTracker, "dismissFeedback">,
  sidecarId: string,
): OperationReport | undefined {
  if (state.phase !== "failed" || !state.error || state.presentation) return;
  const send = state.method === "session.prompt";
  if (send && state.feedbackDismissed) return;
  function dismissSend() {
    tracker.dismissFeedback(state);
  }
  return operationFailure(new RequestFailure(state.error), {
    facts: {
      ...state.facts,
      action: state.facts?.action ?? state.method,
      target: { ...state.facts?.target, sidecarId },
    },
    group: state.method === "session.rename" ? true : undefined,
    dismiss: send ? dismissSend : undefined,
  });
}

export function operationFailureNote(
  report: OperationReport,
): Note | undefined {
  const kind = report.kind === "failure" ? "error" : report.kind;
  const pending = report.pendingCreation;
  const operation = (target?: FailureTarget): Note["operation"] => ({
    ...target,
    taskID: report.taskID,
    ...pending,
  });
  const pendingAction = pending && {
    label: "New session",
    command: "session.open-pending",
    args: pending,
  };
  const lifetime = kind === "info" ||
      (kind !== "conflict" && report.severity === "quiet")
    ? "timed"
    : "sticky";
  if (report.cause === undefined && report.title !== undefined) {
    const target = report.facts?.target;
    return {
      id: `operation/${target?.sidecarId ?? "local"}/${report.occurrence}`,
      dismissalKey: report.occurrence,
      kind,
      lifetime,
      title: report.title,
      body: report.facts?.reason,
      operation: operation(target),
      actions: pendingAction ? [pendingAction] : [],
    };
  }
  const grouped = report.kind === "failure" && report.group &&
    !report.recover && !report.discard &&
    !report.occurrence;
  const failureValue = noticeFailure(report.cause, report.facts);
  if (!failureValue) return;
  const { reason, details: authoredDetails, status } = failureValue.facts ?? {};
  const hasCause = localFailureCause(failureValue) != null ||
    report.cause instanceof RequestFailure && report.cause.cause != null;
  const preference = report.facts?.action === "prefs.set" ||
    failureValue.facts?.action === "prefs.set";
  const source = failureValue.diagnosticSource === "server"
    ? "server"
    : "browser";
  const useFallback = hasCause || preference || !!report.fallbackReason;
  const usable = (text: string | undefined) =>
    text?.trim() && text.trim() !== GENERIC_FAILURE_REASON ? text : undefined;
  // Synthetic diagnostic detail is not the reason a preference could not save.
  const diagnosticOnly = preference && authoredDetails ===
      operationFailureDetail({ ...failureValue, facts: undefined }, source);
  const note = presentFailureNote(
    useFallback
      ? inheritFailureOccurrence(failureValue, {
        ...failureValue,
        facts: {
          ...failureValue.facts,
          reason: usable(reason),
          details: diagnosticOnly ? undefined : usable(authoredDetails),
        },
      })
      : failureValue,
    !grouped,
  );
  const failure = notificationFailure(note)!;
  // Explicit notices describe what happened. Only failures borrow the failure
  // heading; an indeterminate receipt borrows the pending heading.
  const title = report.title ??
    (report.kind === "warning"
      ? unconfirmedHeading(failure.action)
      : failure.heading);
  const { occurrence: _occurrence, ...details } = failure;
  const diagnostic = operationFailureDetail(failure.value, source);
  const fallback = useFallback && failure.generic
    ? operationFallbackReason(
      report,
      preference,
      report.kind === "warning" || failure.kind === "pending",
    ) + (status === undefined ? "" : ` (HTTP ${status})`)
    : undefined;
  const target = failure.value.facts?.target;
  // Validation is a display sentinel, not a diagnostic identity. Two local
  // refusals can use it without sharing a delivery or dismissal episode.
  const occurrence = report.occurrence ??
    (failure.value.diagnosticID === "validation"
      ? failureOccurrence(failure.value)
      : failure.value.diagnosticID);
  return {
    ...note,
    kind,
    title,
    detail: {
      kind: "failure",
      value: {
        ...details,
        heading: title,
        reason: (report.title ? report.facts?.reason : undefined) ??
          fallback ?? details.reason,
        ...(fallback && { generic: undefined }),
        details: diagnostic,
      },
    },
    id: grouped
      ? `operation/${note.id}`
      : `operation/${target?.sidecarId ?? "local"}/${occurrence}`,
    operation: operation(target),
    actions: pendingAction ? [pendingAction] : note.actions,
    dismissalKey: grouped ? note.dismissalKey : occurrence,
    lifetime,
  };
}
function noticeFailure(
  cause: unknown,
  context?: FailureFacts,
): PublicFailure | undefined {
  if (cause instanceof RequestReleased || isCancellation(cause)) return;
  if (cause instanceof FeedbackFailure) cause = cause.feedback;
  if (isFeedback(cause)) {
    if (cause.failure) cause = new RequestFailure(cause.failure.value);
    else if (cause.kind === "error" || cause.kind === "info") {
      cause = new RequestFailure(inheritFailureOccurrence(cause, {
        code: "action.local",
        retry: "new-intent",
        diagnosticID: cause.diagnosticID ?? randomID(),
        facts: { ...context, reason: cause.text },
      }));
    } else return;
  }
  return cause instanceof RequestFailure
    ? contextualFailure(cause.failure, context)
    : localFailure(
      cause,
      (id, error) => console.error("Action diagnostic", id, error),
      context,
    );
}

/** Notification surfaces borrow the same owner and rule as inline feedback. */
export function failureNote(
  cause: unknown,
  context?: FailureFacts,
): Note | undefined {
  const failure = noticeFailure(cause, context);
  return failure && presentFailureNote(failure);
}

function presentFailureNote(failure: PublicFailure, isolate = false): Note {
  const placement = { surface: "notification" } as const;
  const feedback = isolate
    ? shipped.describe(failure, placement)
    : shipped.present(failure, placement);
  // Delivery compares public facts. The notification itself owns occurrence.
  const { occurrence: _occurrence, ...value } = feedback.failure!;
  const target = failure.facts?.target;
  return {
    id: failure.code.startsWith("storage.")
      ? `storage/${target?.sidecarId ?? "local"}`
      : `failure/${feedback.identity}`,
    kind: feedback.kind === "error" ? "error" : "info",
    dismissalKey: `failure/${feedback.failure!.count}`,
    dismissOnView: false,
    title: feedback.text,
    detail: { kind: "failure", value },
    sessionRef: target?.sessionID
      ? { sidecar: target.sidecarId ?? "local", session: target.sessionID }
      : undefined,
    actions: target?.sessionID
      ? [{
        label: "Open session",
        command: "session.open",
        args: {
          sidecarId: target.sidecarId ?? "local",
          sessionID: target.sessionID,
        },
        default: true,
      }]
      : [],
  };
}

/** One replaceable server-storage failure, projected through the normal owner. */
export function storageFailureNote(
  sidecarId: string,
  state: import("@otk/protocol").StorageState,
): Note | undefined {
  const failure = state.degraded ? state.failure : state.gap
    ? {
      code: "storage.recovered",
      retry: "none" as const,
      diagnosticID: `storage-recovered-${state.gap}`,
    }
    : undefined;
  if (!failure) return;
  const note = operationFailureNote(
    state.degraded
      ? operationFailure(new RequestFailure(failure), {
        facts: { target: { sidecarId } },
      })
      : operationNotice("info", "Storage is available again", {
        cause: new RequestFailure(failure),
        occurrence: failure.diagnosticID,
        facts: { target: { sidecarId } },
      }),
  );
  return note &&
    {
      ...note,
      id: `storage/${sidecarId}`,
      dismissalKey: `storage/${state.gap}`,
    };
}
/** The generic notification registry carries opaque feature detail only. */
export function notificationFailure(
  note: Note,
): FailurePresentation | undefined {
  const detail = note.detail as
    | { kind?: string; value?: Omit<FailurePresentation, "occurrence"> }
    | undefined;
  if (detail?.kind === "failure" && detail.value) {
    return { ...detail.value, occurrence: note.id } as FailurePresentation;
  }
  if (note.kind !== "error") return;
  const failure = errorFeedback(note.body || GENERIC_FAILURE_REASON)!.failure!;
  // A notification title is already an outcome heading, not an action verb.
  return { ...failure, heading: note.title, action: note.title };
}
export function sessionFailure(
  observation: import("@otk/protocol").ErrorObservation | undefined,
  reason: string | undefined,
  context: FailureFacts,
): PublicFailure | undefined {
  if (!observation && !reason) return;
  const prior = observation?.failure;
  const failure: PublicFailure = {
    code: prior?.code ?? "session.failure",
    retry: prior?.retry ?? "none",
    diagnosticID: prior?.diagnosticID ?? observation?.id ??
      `session/${context.target?.sidecarId ?? "local"}/${
        context.target?.sessionID ?? "unknown"
      }`,
    facts: {
      ...context,
      ...prior?.facts,
      target: { ...prior?.facts?.target, ...context.target },
      reason: publicFailureReason(
        prior?.facts?.reason ?? observation?.message ?? reason ??
          GENERIC_FAILURE_REASON,
      ),
      status: prior?.facts?.status ?? observation?.status,
    },
  };
  return observation ? inheritFailureOccurrence(observation, failure) : failure;
}
export function presentFailure(
  failure: import("@otk/protocol").PublicFailure,
  placement?: FailurePlacement,
): Feedback {
  return shipped.present(failure, placement);
}

/** The reply line presents only the verdict published by the harness. */
export function runStatusFeedback(
  status: import("@otk/protocol").RunStatus | undefined,
  openWork?: () => void,
): Feedback | undefined {
  if (status?.state === "retrying") {
    return {
      kind: "pending",
      text: `Retrying (attempt ${status.attempt})`,
      action: openWork ? { label: "Work log", run: openWork } : undefined,
    };
  }
  if (status?.state !== "failed") return;
  const text = `Failed: ${status.cause}`;
  const described = presentFailure(
    status.failure ?? {
      code: "native.execution",
      retry: "none",
      diagnosticID: "validation",
      facts: { reason: status.cause },
    },
  );
  return {
    ...described,
    text,
    action: undefined,
    failure: described.failure && {
      ...described.failure,
      heading: text,
      reference: undefined,
      target: { label: "" },
    },
  };
}

/** Keep the native record for Source and Details, but paint it only once. */
export function isRunFailureRecord(
  status: import("@otk/protocol").RunStatus | undefined,
  part: import("@otk/protocol").Part,
): boolean {
  return part.kind === "external" && !!part.failure &&
    (part.failure.facts?.runVerdict === true ||
      status?.state === "failed" &&
        part.failure.diagnosticID === status.failure?.diagnosticID);
}
/**
 * A session view's composer-origin pointer: its own composer feedback, or the
 * session's retained composer submission failure when another client
 * submitted it. Either spends the view's one pointer before the session
 * indicator.
 */
export function composerPointer(
  failures: readonly PublicFailure[],
  view: FailureTarget | undefined,
  local: Feedback | undefined,
  hasRecord: (messageID: string) => boolean,
): Feedback | undefined {
  const placement = { surface: "feedback", view, hasRecord } as const;
  if (local) {
    const value = local.failure;
    if (!value?.value.facts?.record) return local;
    const shown = shipped.describe(value.value, placement);
    return {
      ...local,
      text: shown.text,
      failure: {
        ...shown.failure!,
        occurrence: value.occurrence,
        count: value.count,
        occurrences: value.occurrences,
      },
    };
  }
  for (const failure of failures) {
    if (
      failure.facts?.origin !== "composer" || !failure.facts.record ||
      !sameView(failure.facts.target, view)
    ) continue;
    return shipped.describe(failure, placement);
  }
  return local;
}
/** The composer renders this value before it can occupy a view's pointer slot. */
export function sessionComposerFeedback(
  state: import("@otk/protocol").SessionErrorState | undefined,
  view: FailureTarget | undefined,
  local: Feedback | undefined,
  hasRecord: (messageID: string) => boolean,
): Feedback | undefined {
  return composerPointer(
    (state?.observations ?? []).flatMap((observation) => {
      const target = observation.failure?.facts?.target;
      if (
        target?.sessionID && target.sessionID !== view?.sessionID ||
        target?.sidecarId && target.sidecarId !== (view?.sidecarId ?? "local")
      ) return [];
      const failure = !observation.cleared && observation.failure &&
        sessionFailure(observation, undefined, { target: view });
      return failure ? [failure] : [];
    }),
    view,
    local,
    hasRecord,
  );
}
export function placeFailure(
  failure: PublicFailure,
  placement: FailurePlacement,
  occupant?: Feedback,
): Feedback | undefined {
  return shipped.place(failure, placement, occupant);
}

export interface SessionFailurePlacement {
  readonly target: Pick<Selection, "sidecarId" | "sessionID">;
  readonly composerProgress?: string;
  readonly composerSubmitProgress?: string;
  readonly composerCommandProgress?: string;
  readonly composerRecord?: Feedback;
  readonly takeoverFeedback?: Feedback;
  readonly sessionRecord?: {
    feedback: Feedback;
    revision: number;
  };
  /** Neutral availability readouts. The operation's error belongs to Toast. */
  readonly emptyPage?: Feedback;
  readonly earlierPage?: Feedback;
}

export function composerCommandProgress(
  feedback?: Feedback,
): string | undefined {
  const method = feedback?.method ?? feedback?.failure?.value.facts?.action;
  if (
    feedback?.kind === "pending" &&
    (method === "session.shell" || method === "session.command" ||
      method === "session.compact")
  ) return feedback.text;
}

/** Session feedback can describe other controls; only submit facts reach Send. */
export function composerSubmitProgress(
  feedback?: Feedback,
): string | undefined {
  if (feedback?.kind !== "pending" && feedback?.kind !== "connection") return;
  const method = feedback.method ?? feedback.failure?.value.facts?.action;
  if (method === "session.prompt" || method === "session.outbox.enqueue") {
    return feedback.text;
  }
}

/** Place retained native facts once; operations keep their frame reporter. */
export function sessionFailurePlacement(input: {
  target: SessionFailurePlacement["target"] & FailureTarget;
  diagnostics?: SessionErrorState;
  local?: Feedback;
  transcript: Pick<TranscriptState, "messageIDs" | "retryOlderPage"> & {
    messagesByID?: TranscriptState["messagesByID"];
    gaps?: readonly { failure?: FailureValue }[];
  };
  pageFailure?: string | FailureValue;
  /** The session's prompt bubbles own the failures they show. */
  ledger?: Pick<
    import("./prompt-ledger-view.ts").PromptLedgerView,
    "ownsFailure"
  >;
  retry?(): void;
}): SessionFailurePlacement {
  const { target, diagnostics, local, transcript, pageFailure, ledger } = input;
  const observations = (diagnostics?.observations ?? []).filter((item) => {
    if (item.cleared || item.source !== "event" || !item.failure) return false;
    const { facts, diagnosticID } = item.failure;
    // 2.229 / D105: a verdict's diagnostic cannot grow a second outlet even
    // when its turn is reverted, paged out, or not yet acquired.
    if (facts?.runVerdict) return false;
    const row = facts?.record &&
      transcript.messagesByID?.[facts.record.messageID];
    if (
      row?.role === "context" && row.runStatus?.state === "failed" &&
      row.runStatus.failure?.diagnosticID === diagnosticID
    ) return false;
    return (!facts?.target?.sessionID ||
      facts.target.sessionID === target.sessionID) &&
      (!facts?.target?.sidecarId ||
        facts.target.sidecarId === target.sidecarId) &&
      !ledger?.ownsFailure(diagnosticID);
  });
  const hasRecord = (id: string) => transcript.messageIDs.includes(id);
  const composer = sessionComposerFeedback(
    diagnostics && {
      ...diagnostics,
      observations: observations.filter(({ failure }) =>
        failure?.code === "native.execution" || !!failure?.facts?.record
      ),
    },
    target,
    local?.failure || local?.kind === "error" ? undefined : local,
    hasRecord,
  );
  const progress = composer?.kind === "pending" ||
    composer?.kind === "connection";
  const observation = observations.find(({ failure }) =>
    failure?.code === "native.execution" ||
    failure?.facts?.origin !== "composer" && !!failure?.facts?.record
  );
  const failure = observation &&
      (!composer?.diagnosticID ||
        composer.diagnosticID !== observation.failure?.diagnosticID)
    ? sessionFailure(observation, undefined, {
      actionLabel: "Running session",
      target,
    })
    : undefined;
  const feedback = failure && placeFailure(failure, {
    surface: "session",
    view: target,
    hasRecord,
  }, composer);
  const hasRows = transcript.messageIDs.length > 0;
  const pageReadout = (description: string, retry = input.retry): Feedback => ({
    kind: "info",
    text: "Messages unavailable",
    action: retry && { label: "Retry messages", description, run: retry },
  });
  return {
    target,
    composerProgress: progress ? composer.text : undefined,
    composerSubmitProgress: composerSubmitProgress(composer),
    composerCommandProgress: composerCommandProgress(composer),
    composerRecord: progress ? undefined : composer,
    takeoverFeedback: composer,
    sessionRecord: feedback && diagnostics &&
      { feedback, revision: diagnostics.revision },
    emptyPage: pageFailure && !hasRows
      ? pageReadout("Missing messages - retry loading the conversation.")
      : undefined,
    earlierPage: pageFailure && hasRows &&
        !transcript.gaps?.some((gap) => gap.failure === pageFailure)
      ? pageReadout(
        transcript.retryOlderPage
          ? "Earlier messages - retry loading the previous page of this conversation."
          : "Messages - retry refreshing this conversation.",
        transcript.retryOlderPage,
      )
      : undefined,
  };
}

/** D74: a run has a short inline witness; the panel owns its full record. */
export function workFailureFeedback(
  run: { label: string; failure?: PublicFailure; failureReason?: string },
  show?: () => void,
): Feedback {
  const heading = `${run.label} failed`;
  const feedback = (run.failure && placeFailure(run.failure, "record")) ??
    errorFeedback(run.failureReason ?? heading)!;
  const reason = feedback.failure?.reason ?? feedback.text;
  return {
    ...feedback,
    text: reason === heading ? heading : `${heading}: ${reason}`,
    failure: { ...feedback.failure!, heading },
    action: show && {
      label: "Show in Work log",
      description: "Failure record - open it in the Work log.",
      run: show,
    },
  };
}

/** Target-bound presentation outlives any mounted view and borrows request state. */
export function isQuestionResponse(method: string): boolean {
  return method === "question.reply" || method === "question.reject";
}

export function requestFeedback(
  state: Readonly<OperationState>,
  metadata: RequestMetadataRegistry,
  tracker: RequestTracker,
): Feedback | undefined {
  if (state.presentation === "delivery") return;
  if (state.presentation === "background") return;
  if (state.presentation === "delivery-result" && state.error) return;
  const identified = (value: Feedback): Feedback => ({
    ...value,
    identity: state.ref.key,
    method: state.method,
  });
  if (state.phase === "released" || state.phase === "succeeded") return;
  if (state.error) {
    if (state.feedbackDismissed) return;
    const shown = shipped.place(state.error, {
      surface: "feedback",
      view: state.error.facts?.target,
    });
    if (!shown) return;
    return {
      ...shown,
      identity: state.ref.key,
      diagnosticID: state.error.diagnosticID,
      ...(state.phase === "failed" && !state.error.facts?.record
        ? { dismiss: () => tracker.dismissFeedback(state) }
        : {}),
    };
  }
  if (state.connection === "authentication-required") {
    return identified({
      kind: "connection",
      text: "Sign in to continue checking this action",
    });
  }
  if (state.connection !== "connected") {
    return identified(
      shipped.connection(state.connection === "client-outdated"),
    );
  }
  if (
    state.progress && state.progress.code !== "working" &&
    state.progress.code !== "queued"
  ) {
    return identified(shipped.progress(state.progress));
  }
  return identified({
    kind: "pending",
    text: metadata.get(state.method)!.pending,
  });
}

export function createRequestFeedback(
  tracker: RequestTracker,
  owner: string,
  metadata: RequestMetadataRegistry,
): FeedbackOwner {
  let local: Feedback | undefined;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    current() {
      // A new local/admission rejection is its own outcome, not a replacement
      // result for older work. Keep it visible until its owner clears it.
      if (local) return local;
      const operations = tracker.operations(owner).filter(({ state }) => {
        const description = metadata.get(state.method);
        return description?.kind === "mutation" &&
          description.presentation !== "feature-owned" &&
          state.presentation !== "delivery" &&
          state.presentation !== "background" &&
          state.presentation !== "feature-owned" &&
          !isQuestionResponse(state.method);
      });
      const operation =
        operations.findLast((operation) =>
          metadata.get(operation.state.method)?.presentation !== "bookkeeping"
        ) ?? operations.at(-1);
      return operation && requestFeedback(operation.state, metadata, tracker);
    },
    subscribe(listener) {
      listeners.add(listener);
      const release = tracker.subscribe(listener);
      return () => {
        listeners.delete(listener);
        release();
      };
    },
    fail(cause) {
      const feedback = actionFeedback(cause);
      const notice = feedback &&
          (feedback.kind === "info" || feedback.kind === "error") &&
          !feedback.failure?.value.facts?.record
        ? {
          ...feedback,
          dismiss() {
            if (local !== notice) return;
            local = undefined;
            notify();
          },
        }
        : feedback;
      local = notice;
      notify();
    },
    clear() {
      local = undefined;
      notify();
    },
  };
}

/** The cause a report's notice belongs to, when its owner declared one
 * (plan decision 3). Reports without one keep their own identity. */
export function noticeCause(report: OperationReport): string | undefined {
  return report.notice?.cause;
}

/** The target a failure notice is about, and what the person calls it. */
export function noticeTarget(note: Note): { key: string; label?: string } {
  const target = notificationFailure(note)?.value.facts?.target;
  return {
    key: JSON.stringify([
      target?.sidecarId ?? note.operation?.sidecarId ?? "local",
      target?.sessionID ?? target?.directory ?? note.operation?.sessionID ??
        note.operation?.directory ?? "",
    ]),
    label: target?.label ?? note.location?.session,
  };
}
