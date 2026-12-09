// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import type {
  SigningKey,
  SigningKeyRef,
  SigningPoolEntry,
  SigningSource,
  SigningVolunteer,
} from "@otk/protocol";
import {
  AgentClient,
  checkSignFlags,
  fingerprint,
  parseSshsigPreimage,
  signingKeyType,
  verifySshSignature,
} from "@otk/signing";
import type {
  SigningKeyRecord,
  SigningSourceRecord,
  SigningStore,
  StoreWrite,
} from "@otk/store";
import { encodeBase64 } from "@std/encoding/base64";
import { isAbsolute, join } from "@std/path";

type DiscoveredKey = Omit<SigningKeyRecord, "volunteered">;
type Discovery = { source: SigningSource; keys: DiscoveredKey[] };
type Agent = Pick<AgentClient, "identities" | "sign">;

export type SigningVolunteerFacts = Readonly<SigningVolunteer> & {
  discovery?: { source: Readonly<SigningSourceRecord>; key: DiscoveredKey };
};

/** Resolve custody against the transaction's current record, not a serving read. */
export function writeSigningVolunteer(
  store: SigningStore,
  input: SigningVolunteerFacts,
  tx: StoreWrite,
): void {
  const current = store.key(input.fingerprint);
  if (!input.volunteered) {
    if (current?.sourceID !== input.sourceID) {
      throw new HarnessError("params", "Unknown signing key");
    }
    store.setVolunteer(current, false, tx);
    return;
  }
  const { discovery } = input;
  if (
    !discovery || discovery.source.id !== input.sourceID ||
    discovery.key.sourceID !== input.sourceID ||
    discovery.key.fingerprint !== input.fingerprint
  ) {
    throw new HarnessError(
      "params",
      "Signing key was not discovered on this source",
    );
  }
  if (current?.volunteered && current.sourceID !== input.sourceID) {
    throw new HarnessError(
      "params",
      "Signing key is already volunteered from another source",
    );
  }
  store.putSource(discovery.source, tx);
  store.setVolunteer(discovery.key, true, tx);
}

async function socketExists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isSocket === true;
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.PermissionDenied
    ) return false;
    throw error;
  }
}

/** Suggested paths are inputs from the OTK process, never supplied by the browser. */
export async function defaultSigningSources(
  env: Readonly<Record<string, string>>,
  present = socketExists,
): Promise<SigningSourceRecord[]> {
  const sources: SigningSourceRecord[] = [];
  if (env.HOME && isAbsolute(env.HOME)) {
    const path = join(env.HOME, ".1password", "agent.sock");
    if (await present(path)) {
      sources.push({
        id: "1password",
        kind: "agent-socket",
        path,
        label: "1Password",
      });
    }
  }
  const path = env.SSH_AUTH_SOCK;
  if (
    path && isAbsolute(path) && !sources.some((source) => source.path === path)
  ) {
    sources.push({
      id: "environment",
      kind: "agent-socket",
      path,
      label: "SSH_AUTH_SOCK",
    });
  }
  return sources;
}

async function discoverSource(
  source: SigningSourceRecord,
  agent: (path: string) => Agent,
): Promise<Discovery> {
  try {
    const keys = new Map<string, DiscoveredKey>();
    for (const { keyBlob, comment } of await agent(source.path).identities()) {
      try {
        signingKeyType(keyBlob);
      } catch {
        // A single unsupported identity does not hide the agent's usable keys.
        continue;
      }
      const id = await fingerprint(keyBlob);
      const label = comment.replaceAll("\0", "").trim().slice(0, 4096) || id;
      keys.set(id, {
        fingerprint: id,
        publicKey: keyBlob,
        label,
        sourceID: source.id,
      });
    }
    return {
      source: { ...source, status: "online" },
      keys: [...keys.values()],
    };
  } catch {
    return { source: { ...source, status: "offline" }, keys: [] };
  }
}

function discoveredKey(
  discoveries: readonly Discovery[],
  sourceID: string,
  fp: string,
): DiscoveredKey | undefined {
  return discoveries.find(({ source }) => source.id === sourceID)?.keys.find((
    { fingerprint },
  ) => fingerprint === fp);
}

function stateKey(
  record: DiscoveredKey,
  volunteered: boolean,
  online: boolean,
): SigningKey {
  return {
    ...record,
    publicKey: encodeBase64(record.publicKey),
    volunteered,
    online,
  };
}

function poolKey(holderID: string, key: SigningKey): SigningPoolEntry {
  const { fingerprint, publicKey, label, online } = key;
  return { holderID, fingerprint, publicKey, label, online };
}

/** Socket I/O is in-memory. Only explicit Volunteer actions persist key custody. */
export class SigningHolder {
  readonly id: string;
  #discovery: Discovery[] = [];
  #refresh?: Promise<void>;
  constructor(
    readonly store: SigningStore,
    readonly suggested: () => Promise<SigningSourceRecord[]>,
    readonly agent: (path: string) => Agent = (path) => new AgentClient(path),
  ) {
    this.id = store.installationID() ?? store.installation();
  }

  async #discover(): Promise<void> {
    const sources = new Map(
      (await this.suggested()).map((source) => [source.id, source]),
    );
    for (const source of this.store.sources()) sources.set(source.id, source);
    this.#discovery = await Promise.all(
      [...sources.values()].map((source) => discoverSource(source, this.agent)),
    );
  }

  async refresh(): Promise<void> {
    const refresh = this.#refresh ??= this.#discover();
    try {
      await refresh;
    } finally {
      if (this.#refresh === refresh) this.#refresh = undefined;
    }
  }

  view(): {
    sources: SigningSource[];
    keys: SigningKey[];
    pool: SigningPoolEntry[];
  } {
    const sources = new Map<string, SigningSource>(
      this.store.sources().map((
        source,
      ) => [source.id, { ...source, status: "unchecked" }]),
    );
    const keys = new Map<string, SigningKey>();
    for (const discovery of this.#discovery) {
      sources.set(discovery.source.id, discovery.source);
      for (const key of discovery.keys) {
        keys.set(
          `${key.sourceID}/${key.fingerprint}`,
          stateKey(key, false, true),
        );
      }
    }
    for (const record of this.store.keys()) {
      const key = `${record.sourceID}/${record.fingerprint}`;
      keys.set(key, stateKey(record, record.volunteered, keys.has(key)));
    }
    return {
      sources: [...sources.values()],
      keys: [...keys.values()],
      pool: [...keys.values()].filter((key) => key.volunteered).map((key) =>
        poolKey(this.id, key)
      ),
    };
  }

  volunteer(input: SigningVolunteer, tx: StoreWrite): void {
    writeSigningVolunteer(this.store, this.volunteerFacts(input), tx);
  }

  /** Only the process-discovered source and a detached public key cross isolates. */
  volunteerFacts(input: SigningVolunteer): SigningVolunteerFacts {
    const { sourceID, fingerprint, volunteered } = input;
    const facts = { sourceID, fingerprint, volunteered };
    if (!volunteered) return facts;
    const source = this.#discovery.find(({ source }) =>
      source.id === input.sourceID
    )?.source;
    const key = discoveredKey(
      this.#discovery,
      input.sourceID,
      input.fingerprint,
    );
    if (!source || !key) return facts;
    const { id, kind, path, label } = source;
    return {
      ...facts,
      discovery: {
        source: { id, kind, path, label },
        key: { ...key, publicKey: new Uint8Array(key.publicKey) },
      },
    };
  }

  volunteered(ref: SigningKeyRef): SigningKeyRecord | undefined {
    const key = ref.holderID === this.id
      ? this.store.key(ref.fingerprint)
      : undefined;
    return key?.volunteered ? key : undefined;
  }

  async sign(
    ref: SigningKeyRef,
    data: Uint8Array,
    flags: number,
  ): Promise<Uint8Array> {
    const key = this.volunteered(ref);
    if (!key) throw new Error("Signing key is not volunteered by this holder");
    parseSshsigPreimage(data);
    const keyType = signingKeyType(key.publicKey);
    if (!checkSignFlags(keyType, flags)) {
      throw new Error("Invalid SSH signing flags");
    }
    const source = this.store.sources().find(({ id }) => id === key.sourceID);
    if (!source) throw new Error("Signing key source is unavailable");
    const preimage = new Uint8Array(data);
    const signature = await this.agent(source.path).sign(
      key.publicKey,
      preimage,
      flags,
    );
    if (!await verifySshSignature(key.publicKey, preimage, signature)) {
      throw new Error("SSH agent returned an invalid signature");
    }
    if (this.volunteered(ref)?.sourceID !== key.sourceID) {
      throw new Error("Signing key was withdrawn while signing");
    }
    return signature;
  }
}
