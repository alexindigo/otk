// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ServerFrame,
  SigningFrame,
  SigningKeyRef,
  SigningPeer,
  SigningPoolEntry,
  SigningScope,
  SigningSet,
  SigningSource,
  SigningVolunteer,
} from "@otk/protocol";
import { OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import { metaList } from "./format.ts";
import { createState, type StateFactory } from "./state.ts";

export const signingDefaultScope: SigningScope = { kind: "default", id: "" };

type Receipt = { revision: number };
type Change = { value?: string | boolean };
type Option = {
  value: string;
  label: string;
  detail?: string;
  unavailable?: string;
};

export interface SigningPickerView {
  value: string;
  options: readonly Option[];
  effective: string;
  provenance: string;
  pending: boolean;
  inlineDetail: string;
  readonly: boolean;
}

function signingPickerDetail(
  effective: string,
  provenance: string,
  pending: boolean,
): string {
  return pending ? "Saving signing key..." : metaList([effective, provenance]);
}

function keyValue(key: SigningKeyRef | "inherit"): string {
  return key === "inherit"
    ? key
    : JSON.stringify([key.holderID, key.fingerprint]);
}

function scopeValue(scope: SigningScope): string {
  return JSON.stringify([scope.kind, scope.id]);
}

function sourceName(
  scope: SigningScope,
  programLabel: (id: string) => string | undefined,
): string {
  if (scope.kind === "default") return "Default key";
  if (scope.kind === "project") return "This project";
  if (scope.id === OTHER_CONTAINER_PROGRAM) return "Other";
  return `Program ${programLabel(scope.id) ?? scope.id}`;
}

function keyLabel(key: SigningKeyRef, frame: SigningFrame): string {
  return frame.pool.find((item) => keyValue(item) === keyValue(key))?.label ??
    `Unavailable key (${key.fingerprint})`;
}

function holderLabel(
  key: SigningFrame["pool"][number],
  frame: SigningFrame,
): string {
  return key.holderLabel ??
    (key.holderID === frame.installation.id
      ? frame.installation.label ?? "This OTK"
      : key.holderID);
}

function poolOptions(frame: SigningFrame): Option[] {
  return frame.pool.map(function keyOption(key) {
    return {
      value: keyValue(key),
      label: key.label,
      detail: metaList([
        holderLabel(key, frame),
        key.fingerprint,
        !key.online && "Offline",
      ]),
    };
  });
}

interface SigningPorts {
  factory?: StateFactory;
  connected(): boolean;
  programLabel(id: string): string | undefined;
  read?(): Promise<SigningFrame>;
  save?(input: SigningSet): Promise<Receipt>;
  volunteer?(input: SigningVolunteer): Promise<Receipt>;
  add?(input: { address: string }): Promise<Receipt>;
  remove?(input: { id: string }): Promise<Receipt>;
  accept?(input: { accept: boolean }): Promise<Receipt>;
}

interface SigningSettingsView {
  label: string;
  connected: boolean;
  accept: { checked: boolean; pending: boolean };
  sources: (SigningSource & {
    keys: {
      fingerprint: string;
      label: string;
      online: boolean;
      checked: boolean;
      pending: boolean;
    }[];
  })[];
  peers: (SigningPeer & { pending: boolean })[];
  pool: (SigningPoolEntry & { id: string; holder: string })[];
}

export interface Signing {
  readonly settings: SigningSettingsView | undefined;
  readonly address: string;
  readonly adding: boolean;
  readonly loading: boolean;
  readonly failed: boolean;
  receive(frame: ServerFrame): void;
  refresh(): Promise<void>;
  picker(scope: SigningScope): SigningPickerView | undefined;
  set(scope: SigningScope, value: string): Promise<boolean> | undefined;
  volunteer(
    sourceID: string,
    fingerprint: string,
    volunteered: boolean,
  ): Promise<boolean>;
  editAddress(address: string): void;
  add(): Promise<void>;
  remove(id: string): Promise<boolean>;
  accept(accept: boolean): Promise<boolean>;
  stop(): void;
}

/** One per serving OTK. Receipts acknowledge writes; the publication owns the
 * effective policy and pool. A requested choice is visible until both arrive. */
export function createSigning(ports: SigningPorts): Signing {
  const { state, update } = (ports.factory ?? createState)({
    frame: undefined as SigningFrame | undefined,
    changes: {} as Record<string, Change | undefined>,
    address: "",
    loading: false,
    failed: false,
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
      frame.t !== "signing" || frame.revision <= (state.frame?.revision ?? 0)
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
      draft.failed = false;
    });
    try {
      receive(await ports.read());
    } catch {
      update(function failed(draft) {
        draft.failed = true;
      });
    } finally {
      update(function settled(draft) {
        draft.loading = false;
      });
    }
  }

  async function change<T>(
    target: string,
    value: Change["value"],
    effect: ((input: T) => Promise<Receipt>) | undefined,
    input: T,
  ): Promise<boolean> {
    if (!effect || !ports.connected() || state.changes[target]) return false;
    update(function admit(draft) {
      draft.changes[target] = { value };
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
        delete draft.changes[target];
      });
    }
  }

  function picker(scope: SigningScope): SigningPickerView | undefined {
    const frame = state.frame;
    const id = scopeValue(scope);
    const entry = frame?.policy.find((item) => scopeValue(item.scope) === id);
    if (!frame || !entry) return;
    const pending = state.changes[id];
    const value = pending?.value as string | undefined ??
      keyValue(entry.setting);
    const options: Option[] = [
      {
        value: "inherit",
        label: scope.kind === "default" ? "No default key" : "Inherit",
      },
      ...poolOptions(frame),
    ];
    if (
      entry.setting !== "inherit" &&
      !options.some((key) => key.value === keyValue(entry.setting))
    ) {
      options.push({
        value: keyValue(entry.setting),
        label: keyLabel(entry.setting, frame),
        unavailable: "This key is no longer in the pool",
      });
    }
    const desired = entry.desired;
    const key = desired &&
      frame.pool.find((item) => keyValue(item) === keyValue(desired.key));
    const effect = desired
      ? keyLabel(desired.key, frame)
      : "No OTK signing key";
    const effective = key && !key.online ? `${effect} (offline)` : effect;
    const provenance = desired
      ? `In effect: ${sourceName(desired.source, ports.programLabel)}`
      : "In effect: No signing policy";
    return {
      value,
      options,
      effective,
      provenance,
      pending: !!pending,
      inlineDetail: signingPickerDetail(effective, provenance, !!pending),
      readonly: !ports.connected(),
    };
  }

  function set(
    scope: SigningScope,
    value: string,
  ): Promise<boolean> | undefined {
    const entry = picker(scope);
    if (!entry || entry.value === value) return;
    const found = state.frame?.pool.find((key) => keyValue(key) === value);
    const key = value === "inherit"
      ? value
      : found && { holderID: found.holderID, fingerprint: found.fingerprint };
    if (key) {
      return change(scopeValue(scope), value, ports.save, { scope, key });
    }
  }

  function volunteerTarget(sourceID: string, fingerprint: string): string {
    return JSON.stringify(["volunteer", sourceID, fingerprint]);
  }

  function volunteer(
    sourceID: string,
    fingerprint: string,
    volunteered: boolean,
  ) {
    return change(
      volunteerTarget(sourceID, fingerprint),
      volunteered,
      ports.volunteer,
      { sourceID, fingerprint, volunteered },
    );
  }

  function editAddress(address: string): void {
    update(function edit(draft) {
      draft.address = address;
    });
  }

  async function add(): Promise<void> {
    const captured = state.address;
    const address = captured.trim();
    if (!address) return;
    if (
      await change("add", address, ports.add, { address }) &&
      state.address === captured
    ) {
      editAddress("");
    }
  }

  function remove(id: string) {
    return change(`peer:${id}`, undefined, ports.remove, { id });
  }

  function accept(accept: boolean) {
    return change("accept", accept, ports.accept, { accept });
  }

  function settings() {
    const frame = state.frame;
    if (!frame) return;
    return {
      label: frame.installation.label ?? "This OTK",
      connected: ports.connected(),
      accept: {
        checked: state.changes.accept?.value as boolean | undefined ??
          frame.acceptPeers ?? false,
        pending: !!state.changes.accept,
      },
      sources: frame.sources.map(function source(source) {
        return {
          ...source,
          keys: frame.keys.filter((key) => key.sourceID === source.id).map(
            function localKey(key) {
              const change =
                state.changes[volunteerTarget(key.sourceID, key.fingerprint)];
              return {
                fingerprint: key.fingerprint,
                label: key.label,
                online: key.online,
                checked: change?.value as boolean | undefined ??
                  key.volunteered,
                pending: !!change,
              };
            },
          ),
        };
      }),
      peers: (frame.peers ?? []).map(function peer(peer) {
        return { ...peer, pending: !!state.changes[`peer:${peer.id}`] };
      }),
      pool: frame.pool.map(function poolKey(key) {
        return { ...key, id: keyValue(key), holder: holderLabel(key, frame) };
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
    get address() {
      return state.address;
    },
    get adding() {
      return !!state.changes.add;
    },
    get loading() {
      return state.loading;
    },
    get failed() {
      return state.failed;
    },
    receive,
    refresh,
    picker,
    set,
    volunteer,
    editAddress,
    add,
    remove,
    accept,
    stop,
  };
}

export interface ProjectSigning {
  readonly picker: SigningPickerView | undefined;
  pick(value: string): Promise<boolean> | undefined;
  refresh(): Promise<void>;
}

export function bindProjectSigning(
  signing: Signing,
  id: string,
  liveID: () => string | undefined,
): ProjectSigning {
  const scope = { kind: "project", id } as const;
  function pick(value: string) {
    if (liveID() === id) return signing.set(scope, value);
  }
  return {
    get picker() {
      const picker = signing.picker(scope);
      return picker &&
        { ...picker, readonly: picker.readonly || liveID() !== id };
    },
    pick,
    refresh: signing.refresh,
  };
}
