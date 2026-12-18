// SPDX-License-Identifier: LGPL-3.0-only
import type { FormAnswer, FormField } from "./forms.ts";
import type { OperationContext } from "./requests.ts";
import type { RequestMetadata } from "./request-metadata.ts";
import type { AgentOption } from "./rpc.ts";
import type { ModelCatalog } from "./models.ts";
import type { SignInTerminal, SignInTerminalLaunch } from "./terminals.ts";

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
