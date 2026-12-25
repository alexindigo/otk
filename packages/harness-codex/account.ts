// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Call,
  ProviderIntegrationFact,
  ProvidersCapability,
  ProviderSourceFact,
  ProviderStartInput,
} from "@otk/contract";
import { AdapterFailure } from "./failure.ts";
import { object, type ObjectValue, text } from "./values.ts";

export const signInText = "Run codex login in this container.";
const integrationID = "openai", methodID = "codex-login";

const accountLabels: Record<string, string> = {
  apiKey: "API key",
  chatgpt: "ChatGPT",
  amazonBedrock: "Amazon Bedrock",
  gcp: "Google Cloud",
};

export function isSignedOut(value: unknown): boolean {
  const result = object(value);
  return result?.requiresOpenaiAuth === true && !object(result.account);
}

/** The account Codex uses. None at all when its provider needs no sign-in. */
export function accountFacts(value: unknown): ProviderIntegrationFact[] {
  const result = object(value), account = object(result?.account);
  if (!account && !isSignedOut(value)) return [];
  const kind = text(account?.type) ?? "";
  const label = accountLabels[kind] ?? (kind || "Codex");
  const email = text(account?.email), plan = text(account?.planType);
  const org = text(account?.workspaceName);
  const source: ProviderSourceFact = account
    ? {
      description: `Codex uses ${label}.`,
      state: "signed-in",
      account: {
        ...(email && { email }),
        ...(plan && { plan }),
        ...(org && { org }),
      },
    }
    : {
      description: "Codex is signed out.",
      state: "signed-out",
      reason: signInText,
    };
  return [{
    id: integrationID,
    name: "OpenAI",
    methods: [{ kind: "external", id: methodID, label: "Codex login", source }],
    // Codex owns the credential, so OTK offers no action on it.
    connections: account
      ? [{ kind: "environment", label: email ?? label, needsAuth: false }]
      : [],
  }];
}

function refused(): AdapterFailure {
  return new AdapterFailure(
    "unsupported",
    "Codex keeps its own account. Use codex login and codex logout in this container.",
  );
}

type AccountPorts = {
  read(
    method: string,
    params: ObjectValue,
    signal: AbortSignal,
  ): Promise<unknown>;
  /** Start another child, unless that would cut off work. */
  restart(signal: AbortSignal): Promise<void>;
};

/** Shows Codex's account. Signing in and out stays with Codex itself. */
export class Account {
  /** What the running child last said. */
  #signedOut = false;

  constructor(private readonly ports: AccountPorts) {}

  observe(value: unknown) {
    this.#signedOut = isSignedOut(value);
  }

  /** A running child never notices `codex login`; only a new one does. */
  async lookAgain(signal: AbortSignal): Promise<void> {
    if (this.#signedOut) await this.ports.restart(signal);
  }

  async #list(signal: AbortSignal) {
    const value = await this.ports.read("account/read", {}, signal);
    this.observe(value);
    return accountFacts(value);
  }

  async #start(input: ProviderStartInput, { signal }: Call) {
    if (input.kind !== "external" || input.methodID !== methodID) {
      throw refused();
    }
    await this.#list(signal);
    await this.lookAgain(signal);
    await this.#list(signal);
    if (this.#signedOut) throw new AdapterFailure("provider-auth", signInText);
    return {};
  }

  readonly capability: ProvidersCapability = {
    list: async (_input, { signal }) => ({ items: await this.#list(signal) }),
    /** "Connect" looks again: the login itself happens in the container. */
    start: (input, call) => this.#start(input, call),
    // OTK shows an account only when every one of these exists.
    attempt: () => Promise.reject(refused()),
    complete: () => Promise.reject(refused()),
    cancel: () => Promise.reject(refused()),
    account: () => Promise.reject(refused()),
  };
}
