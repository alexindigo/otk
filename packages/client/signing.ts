// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ServerFrame,
  SigningFrame,
  SigningKeyRef,
  SigningPeer,
  SigningPoolEntry,
  SigningScope,
  SigningSelection,
  SigningSet,
  SigningSource,
  SigningVolunteer,
} from "@otk/protocol";
import { OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import { metaList } from "./format.ts";
import { createState, type StateFactory } from "./state.ts";

export const signingDefaultScope: SigningScope = { kind: "default", id: "" };

type Receipt = { revision: number };
type Change = { value?: string | boolean | SigningSelection };
type Option = {
  value: string;
  label: string;
  detail?: string;
  unavailable?: string;
};

export interface SigningPickerView {
  value: string;
  options: readonly Option[];
  allowed: readonly string[];
  defaultOptions: readonly Option[];
  effective: string;
  provenance: string;
  pending: boolean;
  inlineDetail: string;
  readonly: boolean;
}

export type SigningPickerIntent = string | { key: string; checked: boolean };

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
  set(
    scope: SigningScope,
    value: SigningPickerIntent,
  ): Promise<boolean> | undefined;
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
    const setting = pending
      ? pending.value as SigningSelection | "inherit"
      : entry.setting;
    const value = keyValue(setting);
    const options: Option[] = [
      {
        value: "inherit",
        label: scope.kind === "default" ? "No default key" : "Inherit",
      },
      ...poolOptions(frame),
    ];
    const selected = setting === "inherit" ? [] : setting.allowed ?? [setting];
    for (const ref of selected) {
      if (!options.some((key) => key.value === keyValue(ref))) {
        options.push({
          value: keyValue(ref),
          label: keyLabel(ref, frame),
          unavailable: "This key is no longer in the pool",
        });
      }
    }
    const allowed = selected.map(keyValue);
    const desired = entry.desired;
    const key = desired &&
      frame.pool.find((item) => keyValue(item) === keyValue(desired.key));
    const effect = desired
      ? keyLabel(desired.key, frame)
      : "No OTK signing key";
    const count = desired?.key.allowed?.length ?? 1;
    const label = key && !key.online ? `${effect} (offline)` : effect;
    const effective = count > 1 ? `${count} keys, default: ${label}` : label;
    const provenance = desired
      ? `In effect: ${sourceName(desired.source, ports.programLabel)}`
      : "In effect: No signing policy";
    return {
      value,
      options,
      allowed,
      defaultOptions: options.filter((option) =>
        allowed.includes(option.value)
      ),
      effective,
      provenance,
      pending: !!pending,
      inlineDetail: signingPickerDetail(effective, provenance, !!pending),
      readonly: !ports.connected(),
    };
  }

  function set(
    scope: SigningScope,
    value: SigningPickerIntent,
  ): Promise<boolean> | undefined {
    const id = scopeValue(scope);
    const frame = state.frame;
    const entry = frame?.policy.find((item) => scopeValue(item.scope) === id);
    if (!frame || !entry || state.changes[id]) return;
    const key = signingPickerSelection(entry.setting, frame.pool, value);
    if (key === undefined) return;
    return change(id, key, ports.save, { scope, key });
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

export function signingPickerSelection(
  setting: SigningSelection | "inherit",
  pool: readonly SigningKeyRef[],
  intent: SigningPickerIntent,
): SigningSelection | "inherit" | undefined {
  const selected = setting === "inherit" ? [] : setting.allowed ?? [setting];
  if (intent === "inherit") {
    return setting === "inherit" ? undefined : "inherit";
  }
  const value = typeof intent === "string" ? intent : intent.key;
  const found = pool.find((ref) => keyValue(ref) === value);
  const included = selected.find((ref) => keyValue(ref) === value);
  if (typeof intent === "string") {
    if (
      !found || keyValue(setting) === intent || (selected.length && !included)
    ) return;
    return signingSelectionOf(found, selected.length ? selected : [found]);
  }
  if (intent.checked === !!included || (intent.checked && !found)) return;
  const allowed = intent.checked && found
    ? [...selected, found]
    : selected.filter((ref) => keyValue(ref) !== value);
  if (!allowed.length) return "inherit";
  const key = allowed.find((ref) => keyValue(ref) === keyValue(setting)) ??
    allowed[0];
  return signingSelectionOf(key, allowed);
}

function signingSelectionOf(
  primary: SigningKeyRef,
  allowed: readonly SigningKeyRef[],
): SigningSelection {
  function reference(ref: SigningKeyRef): SigningKeyRef {
    return { holderID: ref.holderID, fingerprint: ref.fingerprint };
  }
  const key = reference(primary);
  return allowed.length === 1
    ? key
    : { ...key, allowed: allowed.map(reference) };
}

export interface ProjectSigning {
  readonly picker: SigningPickerView | undefined;
  pick(value: SigningPickerIntent): Promise<boolean> | undefined;
  refresh(): Promise<void>;
}

export function bindProjectSigning(
  signing: Signing,
  id: string,
  liveID: () => string | undefined,
): ProjectSigning {
  const scope = { kind: "project", id } as const;
  function pick(value: SigningPickerIntent) {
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
