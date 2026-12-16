// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ComputeTargetSummary,
  OTHER_CONTAINER_PROGRAM,
  type ServerFrame,
  type TargetGrantInput,
  type TargetScope,
  type TargetsFrame,
  type TargetsSnapshot,
  type TargetUpsertInput,
} from "@otk/protocol";
import { createState, type StateFactory } from "./state.ts";

type Receipt = { revision: number };

export interface TargetScopeChoice {
  readonly scope: TargetScope;
  readonly key: string;
  readonly label: string;
}

export interface TargetFormDraft {
  editingID?: string;
  id: string;
  label: string;
  uri: "qemu:///session" | "qemu:///system";
  domain: string;
  sshUser: string;
  workspace: string;
  host: string;
  port: string;
  sshKeyPath: string;
  knownHosts: string;
  allowStart: boolean;
  allowStop: boolean;
  allowSnapshots: boolean;
}

export interface TargetGrantView extends TargetScopeChoice {
  readonly checked: boolean;
  readonly pending: boolean;
}

export interface TargetRowView {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly uri: string;
  readonly domain: string;
  readonly sshUser: string;
  readonly workspace: string;
  readonly host?: string;
  readonly capabilitiesLabel: string;
  readonly removing: boolean;
  readonly grants: readonly TargetGrantView[];
}

export interface TargetSettingsView {
  readonly connected: boolean;
  readonly targets: readonly TargetRowView[];
  readonly draft: TargetFormDraft;
  readonly saving: boolean;
}

export interface TargetsPorts {
  factory?: StateFactory;
  connected(): boolean;
  scopes(): readonly TargetScopeChoice[];
  read?(): Promise<TargetsSnapshot>;
  upsert?(input: TargetUpsertInput): Promise<Receipt>;
  remove?(input: { id: string }): Promise<Receipt>;
  grant?(input: TargetGrantInput): Promise<Receipt>;
  revoke?(input: TargetGrantInput): Promise<Receipt>;
}

export interface Targets {
  readonly settings: TargetSettingsView | undefined;
  readonly loading: boolean;
  receive(frame: ServerFrame): void;
  refresh(): Promise<void>;
  editDraft(patch: Partial<TargetFormDraft>): void;
  startEdit(id: string): void;
  cancelEdit(): void;
  save(): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  setGrant(
    scope: TargetScope,
    targetID: string,
    granted: boolean,
  ): Promise<boolean>;
  stop(): void;
}

export function emptyTargetDraft(): TargetFormDraft {
  return {
    id: "",
    label: "",
    uri: "qemu:///session",
    domain: "",
    sshUser: "tester",
    workspace: "",
    host: "",
    port: "",
    sshKeyPath: "",
    knownHosts: "",
    allowStart: true,
    allowStop: false,
    allowSnapshots: false,
  };
}

export function scopeKey(scope: TargetScope): string {
  return `${scope.kind}:${scope.id}`;
}

export function targetScopeChoices(
  programs: readonly { readonly id: string; readonly name: string }[],
): TargetScopeChoice[] {
  const other: TargetScope = { kind: "other", id: OTHER_CONTAINER_PROGRAM };
  return [
    { scope: other, key: scopeKey(other), label: "Other containers" },
    ...programs.map((program) => {
      const scope: TargetScope = { kind: "program", id: program.id };
      return {
        scope,
        key: scopeKey(scope),
        label: `Program: ${program.name}`,
      };
    }),
  ];
}

function summarizeCapabilities(target: ComputeTargetSummary): string {
  const labels: string[] = [];
  if (target.capabilities.lifecycle?.start) labels.push("start");
  if (target.capabilities.lifecycle?.stop) labels.push("stop");
  if (
    target.capabilities.snapshots?.list ||
    target.capabilities.snapshots?.create ||
    target.capabilities.snapshots?.revert ||
    target.capabilities.snapshots?.delete
  ) {
    labels.push("snapshots");
  }
  return labels.length ? labels.join(", ") : "exec, sync, pull";
}

export function draftFromTarget(target: ComputeTargetSummary): TargetFormDraft {
  const cfg = target.config;
  const uri = cfg.uri === "qemu:///system"
    ? "qemu:///system"
    : "qemu:///session";
  const snaps = target.capabilities.snapshots;
  return {
    editingID: target.id,
    id: target.id,
    label: target.label,
    uri,
    domain: typeof cfg.domain === "string" ? cfg.domain : "",
    sshUser: typeof cfg.sshUser === "string" ? cfg.sshUser : "tester",
    workspace: typeof cfg.workspace === "string" ? cfg.workspace : "",
    host: typeof cfg.host === "string" ? cfg.host : "",
    port: typeof cfg.port === "number" ? String(cfg.port) : "",
    sshKeyPath: typeof cfg.sshKeyPath === "string" ? cfg.sshKeyPath : "",
    knownHosts: typeof cfg.knownHosts === "string" ? cfg.knownHosts : "",
    allowStart: target.capabilities.lifecycle?.start === true,
    allowStop: target.capabilities.lifecycle?.stop === true,
    allowSnapshots: Boolean(
      snaps?.list || snaps?.create || snaps?.revert || snaps?.delete,
    ),
  };
}

export function buildUpsertInput(draft: TargetFormDraft): TargetUpsertInput {
  const id = (draft.editingID ?? draft.id).trim();
  const label = draft.label.trim();
  const domain = draft.domain.trim();
  const sshUser = draft.sshUser.trim() || "tester";
  const workspace = draft.workspace.trim();
  const host = draft.host.trim();
  const portRaw = draft.port.trim();
  const sshKeyPath = draft.sshKeyPath.trim();
  const knownHosts = draft.knownHosts.trim();

  const config: Record<string, unknown> = {
    uri: draft.uri,
    domain,
    sshUser,
    workspace,
    ...(host ? { host } : {}),
    ...(portRaw ? { port: Number(portRaw) } : {}),
    ...(sshKeyPath ? { sshKeyPath } : {}),
    ...(knownHosts ? { knownHosts } : {}),
  };

  return {
    id,
    label,
    provider: "libvirt-local",
    config,
    capabilities: {
      lifecycle: {
        start: draft.allowStart,
        stop: draft.allowStop,
      },
      snapshots: {
        list: draft.allowSnapshots,
        create: draft.allowSnapshots,
        revert: draft.allowSnapshots,
        delete: draft.allowSnapshots,
      },
    },
  };
}

/** One per serving OTK. Owns live compute target state, grants, and form draft. */
export function createTargets(ports: TargetsPorts): Targets {
  const { state, update } = (ports.factory ?? createState)({
    frame: undefined as TargetsFrame | undefined,
    changes: {} as Record<string, boolean | undefined>,
    draft: emptyTargetDraft(),
    loading: false,
  });
  const waiters = new Set<{ revision: number; finish(): void }>();

  function receive(frame: ServerFrame): void {
    if (frame.t === "welcome") {
      update(function reset(draft) {
        delete draft.frame;
      });
      return;
    }
    if (
      frame.t !== "targets" || frame.revision <= (state.frame?.revision ?? 0)
    ) return;
    update(function publish(draft) {
      draft.frame = frame;
    });
    for (const waiter of waiters) {
      if (frame.revision < waiter.revision) continue;
      waiters.delete(waiter);
      waiter.finish();
    }
  }

  async function refresh(): Promise<void> {
    if (!ports.connected() || !ports.read || state.loading) return;
    update(function loading(draft) {
      draft.loading = true;
    });
    try {
      const snapshot = await ports.read();
      receive({ t: "targets", ...snapshot });
    } finally {
      update(function settled(draft) {
        draft.loading = false;
      });
    }
  }

  async function mutate<T>(
    key: string,
    optimistic: boolean,
    effect: ((input: T) => Promise<Receipt>) | undefined,
    input: T,
  ): Promise<boolean> {
    if (!effect || !ports.connected() || state.changes[key] !== undefined) {
      return false;
    }
    update(function admit(draft) {
      draft.changes[key] = optimistic;
    });
    try {
      const { revision } = await effect(input);
      if ((state.frame?.revision ?? 0) < revision) {
        const settled = Promise.withResolvers<void>();
        waiters.add({ revision, finish: settled.resolve });
        await settled.promise;
      }
      return true;
    } finally {
      update(function settle(draft) {
        delete draft.changes[key];
      });
    }
  }

  function editDraft(patch: Partial<TargetFormDraft>): void {
    update(function edit(draft) {
      draft.draft = { ...draft.draft, ...patch };
    });
  }

  function startEdit(id: string): void {
    const existing = state.frame?.targets.find((item) => item.id === id);
    if (!existing) return;
    update(function beginEdit(draft) {
      draft.draft = draftFromTarget(existing);
    });
  }

  function cancelEdit(): void {
    update(function reset(draft) {
      draft.draft = emptyTargetDraft();
    });
  }

  async function save(): Promise<boolean> {
    const input = buildUpsertInput(state.draft);
    if (!input.id || !input.label) return false;
    const ok = await mutate("save", true, ports.upsert, input);
    if (ok) cancelEdit();
    return ok;
  }

  async function remove(id: string): Promise<boolean> {
    const ok = await mutate(`remove:${id}`, true, ports.remove, { id });
    if (ok && state.draft.editingID === id) cancelEdit();
    return ok;
  }

  function setGrant(
    scope: TargetScope,
    targetID: string,
    granted: boolean,
  ): Promise<boolean> {
    const key = `grant:${scopeKey(scope)}:${targetID}`;
    const effect = granted ? ports.grant : ports.revoke;
    return mutate(key, granted, effect, { scope, targetID });
  }

  function settings(): TargetSettingsView | undefined {
    const frame = state.frame;
    if (!frame) return undefined;
    const scopes = ports.scopes();
    const grantedSet = new Set(
      frame.grants.map((g) => `${scopeKey(g.scope)}:${g.targetID}`),
    );
    return {
      connected: ports.connected(),
      saving: state.changes.save === true,
      draft: state.draft,
      targets: frame.targets.map(function row(target) {
        const cfg = target.config;
        return {
          id: target.id,
          label: target.label,
          provider: target.provider,
          uri: typeof cfg.uri === "string" ? cfg.uri : "qemu:///session",
          domain: typeof cfg.domain === "string" ? cfg.domain : "",
          sshUser: typeof cfg.sshUser === "string" ? cfg.sshUser : "tester",
          workspace: typeof cfg.workspace === "string" ? cfg.workspace : "",
          host: typeof cfg.host === "string" ? cfg.host : undefined,
          capabilitiesLabel: summarizeCapabilities(target),
          removing: state.changes[`remove:${target.id}`] === true,
          grants: scopes.map(function grantView(choice) {
            const k = `grant:${choice.key}:${target.id}`;
            const pending = state.changes[k];
            return {
              ...choice,
              checked: pending ?? grantedSet.has(`${choice.key}:${target.id}`),
              pending: pending !== undefined,
            };
          }),
        };
      }),
    };
  }

  function stop(): void {
    for (const waiter of waiters) waiter.finish();
    waiters.clear();
  }

  return {
    get settings() {
      return settings();
    },
    get loading() {
      return state.loading;
    },
    receive,
    refresh,
    editDraft,
    startEdit,
    cancelEdit,
    save,
    remove,
    setGrant,
    stop,
  };
}
