// SPDX-License-Identifier: LGPL-3.0-only
import type { FormAnswer, FormField } from "./forms.ts";
import type { OperationContext } from "./requests.ts";
import type { RequestMetadata } from "./request-metadata.ts";
import type { AgentOption } from "./rpc.ts";
import type { ModelCatalog } from "./models.ts";
import type { SignInTerminal, SignInTerminalLaunch } from "./terminals.ts";

export interface ProviderAccountIdentity {
  email?: string;
  plan?: string;
  org?: string;
}

export interface ProviderQuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt?: number;
  detail?: string;
}
export interface ProviderQuotaBudget {
  id: string;
  label: string;
  spent: number;
  limit: number;
  currency?: string;
  resetsAt?: number;
  scope?: string;
}
export interface ProviderQuotaEntry {
  providerID: string;
  label: string;
  state: "ready" | "unavailable" | "stale" | "expired" | "unsupported";
  observedAt?: number;
  plan?: string;
  account?: ProviderAccountIdentity;
  windows: readonly ProviderQuotaWindow[];
  budgets?: readonly ProviderQuotaBudget[];
  detail?: string;
}
export interface ProviderQuotaSnapshot {
  observedAt: number;
  entries: readonly ProviderQuotaEntry[];
}

function accountField(value: unknown): string | undefined {
  // deno-lint-ignore no-control-regex -- Display metadata excludes ASCII controls.
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) return;
  return value.trim().slice(0, 256) || undefined;
}

export function normalizeProviderAccount(
  raw: unknown,
): ProviderAccountIdentity | undefined {
  if (typeof raw !== "object" || raw === null) return;
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) return;
  const fields = raw as Record<string, unknown>;
  const account: ProviderAccountIdentity = {};
  for (const field of ["email", "plan", "org"] as const) {
    const text = accountField(
      Object.hasOwn(fields, field) ? fields[field] : undefined,
    );
    if (text) account[field] = text;
  }
  return Object.keys(account).length ? account : undefined;
}

export interface ExternalProviderSource {
  description: string;
  state:
    | "checking"
    | "signed-in"
    | "signed-out"
    | "sign-in-needed"
    | "unavailable";
  lastGood?: "signed-in" | "signed-out";
  toolID?: string;
  reason?: string;
  signIn?: boolean;
  signOut?: boolean;
  account?: ProviderAccountIdentity;
}

export interface ExternalToolRow {
  id: string;
  name: string;
  source: ExternalProviderSource;
}

export type SignInGuidedState =
  | { kind: "starting" }
  | {
    kind: "ready";
    url: string;
    inputKind: "code" | "callback-url";
    error?: string;
  }
  | {
    kind: "submitting";
    url: string;
    inputKind: "code" | "callback-url";
  }
  | { kind: "interactive"; reason?: string };

export type SignInPromptRecognizer = (
  text: string,
  links: readonly string[],
) => SignInGuidedState;

export interface ExternalToolsCapability {
  list(): ExternalToolRow[];
  refresh(id: string): void | Promise<void>;
  verify?(
    id: string,
    signal?: AbortSignal,
  ): Promise<"signed-in" | "signed-out" | "unavailable">;
  launch(id: string): SignInTerminalLaunch | undefined;
  recognizer?(id: string): SignInPromptRecognizer | undefined;
  signOut?(id: string, signal?: AbortSignal): Promise<void>;
}

export type ToolSignIn = { kind: "tool"; toolID: string };

export type ProviderMethod =
  | { kind: "key"; label: string; fields?: FormField[] }
  | {
    kind: "oauth";
    id: string;
    label: string;
    fields?: FormField[];
  }
  | {
    kind: "external";
    id: string;
    label: string;
    fields?: FormField[];
    source?: ExternalProviderSource;
  }
  | { kind: "command"; id: string; label: string; command: string[] };
export type ProviderConnection =
  | {
    kind: "credential";
    id: string;
    label: string;
    method: string;
    recordedMethod?: string;
    needsAuth: boolean;
    account?: ProviderAccountIdentity;
  }
  | { kind: "environment"; label: string; needsAuth: boolean };
export interface ProviderIntegration {
  id: string;
  name: string;
  mcp?: boolean;
  mcpNeedsAuth?: boolean;
  methods: ProviderMethod[];
  connections: ProviderConnection[];
  /** Core's projection of a settled, actionable mismatch for this instance. */
  mismatch?: { agent: string; model: string; method: ProviderOAuthMethod };
}
export type ProviderOAuthMethod = Extract<ProviderMethod, { id: string }> & {
  kind: "oauth";
};
export interface ProviderLocation {
  directory?: string;
}
/** Only OTK RPCs route instances; adapter inputs keep native location alone. */
export interface ProviderInstanceSelector {
  instance?: string;
}
/** Echoed from the authenticated view that opened a provider dialog. */
export interface ProviderDialogTarget extends ProviderInstanceSelector {
  generation?: string;
  principal?: string;
}
export type ProviderStart =
  & ProviderLocation
  & { integrationID: string }
  & (
    | { kind: "key"; key: string; answer?: FormAnswer }
    | { kind: "oauth"; methodID: string; answer?: FormAnswer }
    | { kind: "external"; methodID: string; answer?: FormAnswer; signIn?: true }
    | { kind: "command"; methodID: string }
  );
export type ProviderAccountAction = ProviderLocation & {
  integrationID: string;
  connectionID: string;
} & ({ kind: "rename"; label: string } | { kind: "activate" | "remove" });
export type ProviderAttemptInfo =
  | { kind: "terminal"; terminal: SignInTerminal; guided?: true }
  | (
    & { expires: number }
    & (
      | { kind: "command" }
      | {
        kind: "oauth";
        url: string;
        instructions: string;
        deviceCode?: string;
        mode: "auto" | "code";
        paste?: true;
      }
    )
  );
export type ProviderAttemptState =
  | "pending"
  | "complete"
  | "failed"
  | "expired";
export interface ProviderAttemptHandle {
  info: ProviderAttemptInfo;
  /** The native generation that created the attempt, never a reconnecting facade. */
  signal: AbortSignal;
  status(signal?: AbortSignal): Promise<ProviderAttemptState>;
  guided?(): SignInGuidedState | undefined;
  complete(code: string, operation?: OperationContext): Promise<void>;
  cancel(operation?: OperationContext): Promise<void>;
}
export interface ProvidersCapability {
  usage?(signal?: AbortSignal): Promise<ProviderQuotaSnapshot>;
  /** Fixed launch specification; never accepts a command or cwd from the view. */
  signIn?(input: Extract<ProviderStart, { kind: "external" }>):
    | SignInTerminalLaunch
    | undefined;
  signInToolID?(input: Extract<ProviderStart, { kind: "external" }>):
    | string
    | undefined
    | Promise<string | undefined>;
  list(
    target: ProviderLocation,
    signal?: AbortSignal,
  ): Promise<ProviderIntegration[]>;
  start(
    input: ProviderStart,
    operation?: OperationContext,
  ): Promise<ProviderAttemptHandle | null>;
  account(
    input: ProviderAccountAction,
    operation?: OperationContext,
  ): Promise<void>;
  observe(listener: () => void): () => void;
  /** Active native model and effective agent metadata; no credential data. */
  readAgentModels?(target: ProviderLocation, signal?: AbortSignal): Promise<{
    agents: readonly AgentOption[];
    catalog: ModelCatalog;
  }>;
}
export type ProviderStartResult =
  | { id: string; info: ProviderAttemptInfo }
  | null;
export interface ProvidersCapabilities {
  providers: ProvidersCapability;
  externalTools: ExternalToolsCapability;
}
export interface ProviderRpcMethods {
  "providers.usage": {
    params: ProviderInstanceSelector & { refresh?: boolean };
    result: ProviderQuotaSnapshot;
  };
  "providers.list": {
    params: ProviderLocation & ProviderInstanceSelector;
    result: ProviderIntegration[];
  };
  "providers.watch": { params: ProviderInstanceSelector; result: null };
  "providers.start": {
    params: (ProviderStart | ToolSignIn) & ProviderDialogTarget;
    result: ProviderStartResult;
  };
  "providers.tools": {
    params: ProviderInstanceSelector;
    result: ExternalToolRow[];
  };
  "providers.tool.refresh": {
    params: ProviderInstanceSelector & { toolID: string };
    result: null;
  };
  "providers.tool.signOut": {
    params: ProviderDialogTarget & { toolID: string };
    result: null;
  };
  "providers.status": { params: { id: string }; result: ProviderAttemptState };
  "providers.guided": {
    params: { id: string };
    result: SignInGuidedState | null;
  };
  "providers.complete": { params: { id: string; code: string }; result: null };
  "providers.cancel": { params: { id: string }; result: null };
  "providers.account": {
    params: ProviderAccountAction & ProviderDialogTarget;
    result: null;
  };
}

export const providerRequestMetadata: Readonly<
  Record<string, RequestMetadata>
> = {
  "providers.usage": {
    kind: "read",
    pending: "Loading provider usage",
    presentation: "feature-owned",
  },
  "providers.tools": {
    kind: "read",
    pending: "Loading tool sign-in status",
    presentation: "feature-owned",
  },
  "providers.tool.refresh": {
    kind: "read",
    pending: "Checking sign-in",
    presentation: "feature-owned",
  },
  "providers.tool.signOut": {
    kind: "mutation",
    pending: "Signing out",
    presentation: "feature-owned",
    privatePayload: true,
  },
  "providers.list": {
    kind: "read",
    pending: "Loading providers",
    presentation: "feature-owned",
  },
  "providers.watch": {
    kind: "lease",
    pending: "Watching providers",
    presentation: "feature-owned",
  },
  "providers.start": {
    kind: "mutation",
    pending: "Connecting provider",
    presentation: "feature-owned",
    privatePayload: true,
  },
  "providers.status": {
    kind: "read",
    pending: "Checking sign-in",
    presentation: "feature-owned",
  },
  "providers.guided": {
    kind: "read",
    pending: "Checking sign-in",
    presentation: "feature-owned",
  },
  "providers.complete": {
    kind: "mutation",
    pending: "Completing sign-in",
    presentation: "feature-owned",
    privatePayload: true,
  },
  "providers.cancel": {
    kind: "mutation",
    pending: "Cancelling sign-in",
    presentation: "feature-owned",
  },
  "providers.account": {
    kind: "mutation",
    pending: "Updating account",
    presentation: "feature-owned",
  },
};
