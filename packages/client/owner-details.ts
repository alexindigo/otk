// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ExternalToolRow,
  ProviderConnection,
  ProviderIntegration,
  ProviderQuotaEntry,
  ProviderQuotaSnapshot,
} from "@otk/protocol";
import type { ExecutionIndicator } from "./execution-owner.ts";
import type { ProviderList, ProviderTools } from "./providers.ts";
import { countLabel } from "./count.ts";
import { age, formatRatio, metaList, remaining } from "./format.ts";
import { usageCost } from "./usage.ts";
import { createState, type StateFactory } from "./state.ts";

export interface OwnerQuotaWindowView {
  id: string;
  label: string;
  percent: number;
  percentLabel: string;
  tone: "normal" | "warning" | "danger";
  reset?: string;
  detail?: string;
}
export interface OwnerProviderView {
  id: string;
  name: string;
  configured: boolean;
  accounts: readonly {
    id: string;
    identity: string;
    auth: string;
    status: string;
  }[];
  status: string;
  quotaState?: ProviderQuotaEntry["state"];
  quotaNote?: string;
  quotaPlan?: string;
  windows: readonly OwnerQuotaWindowView[];
  budgets: readonly {
    id: string;
    label: string;
    amount: string;
    reset?: string;
  }[];
}
export interface OwnerDetailsView {
  owner: ExecutionIndicator;
  sessions?: string;
  source?: string;
  providers: readonly OwnerProviderView[];
  available: readonly OwnerProviderView[];
  otherQuotas: readonly OwnerProviderView[];
  availableLabel: string;
  loadingProviders: boolean;
  providersEmpty: boolean;
  loadingQuota: boolean;
  refreshing: boolean;
  error?: string;
  observedAt?: number;
  updated: string;
}

export function quotaResetLabel(
  at: number | undefined,
  now: number,
): string | undefined {
  if (at === undefined || !Number.isFinite(at)) return;
  if (at <= now) return "Reset due";
  return `Resets in ${remaining(at - now, "minute").text}`;
}
export function ownerAuthLabel(
  connection: ProviderConnection,
  integration?: ProviderIntegration,
): string {
  if (connection.kind === "environment") return "Env";
  switch (connection.method) {
    case "oauth":
      return "OAuth";
    case "key":
      return "API key";
    case "external":
      return integration?.methods.find((method) => method.kind === "external")
        ?.label ?? "CLI login";
    case "command":
      return "CLI login";
    default:
      return "Login";
  }
}
function ownerProvider(
  integration: ProviderIntegration,
  quota: ProviderQuotaEntry | undefined,
  loadingQuota: boolean,
  now: number,
): OwnerProviderView {
  const accounts = integration.connections.map((connection, index) => {
    const account = connection.kind === "credential"
      ? connection.account
      : undefined;
    return {
      id: connection.kind === "credential" ? connection.id : `env-${index}`,
      identity: metaList([account?.email, account?.plan, account?.org]) ||
        connection.label,
      auth: ownerAuthLabel(connection, integration),
      status: connection.needsAuth ? "Needs sign-in" : "Connected",
    };
  });
  const externalConnected = integration.connections.some((connection) =>
    connection.kind === "credential" && connection.method === "external"
  );
  if (!externalConnected) {
    for (const method of integration.methods) {
      if (method.kind !== "external" || method.source?.state !== "signed-in") {
        continue;
      }
      const account = method.source.account;
      accounts.push({
        id: `method:${method.id}`,
        identity: metaList([account?.email, account?.plan, account?.org]) ||
          "Signed in",
        auth: method.label,
        status: "Signed in",
      });
    }
  }
  const configured = accounts.length > 0 || integration.mcpNeedsAuth === true;
  const connected = integration.connections.some((row) => !row.needsAuth);
  const needsAuth = integration.mcpNeedsAuth === true ||
    integration.connections.some((row) => row.needsAuth);
  return {
    id: integration.id,
    name: integration.name,
    configured,
    accounts,
    status: quota && !configured
      ? "Quota readout"
      : connected
      ? "Connected"
      : needsAuth
      ? "Needs sign-in"
      : configured
      ? "Not connected"
      : "Not configured",
    quotaState: quota?.state,
    quotaPlan: quota?.plan,
    quotaNote: quota?.state === "expired"
      ? "Sign in required - token expired"
      : quota?.state === "stale"
      ? "Stale - usage unavailable"
      : quota?.state === "unavailable"
      ? quota.detail ?? "Usage unavailable"
      : quota?.state === "unsupported"
      ? "Usage not supported"
      : quota?.detail ??
        (configured
          ? loadingQuota ? "Loading usage..." : "Usage not reported"
          : undefined),
    windows: (quota?.windows ?? []).map((row) => {
      const percent = Number.isFinite(row.usedPercent)
        ? Math.max(0, Math.min(100, row.usedPercent))
        : 0;
      return {
        id: row.id,
        label: row.label,
        percent,
        percentLabel: `${Math.round(percent)}%`,
        tone: percent >= 95 ? "danger" : percent >= 85 ? "warning" : "normal",
        reset: quotaResetLabel(row.resetsAt, now),
        detail: row.detail,
      };
    }),
    budgets: (quota?.budgets ?? []).map((row) => ({
      id: row.id,
      label: row.label,
      amount: row.currency === "USD"
        ? formatRatio(usageCost(row.spent), usageCost(row.limit))
        : `${formatRatio(String(row.spent), String(row.limit))}${
          row.currency ? ` ${row.currency}` : ""
        }`,
      reset: quotaResetLabel(row.resetsAt, now),
    })),
  };
}

/** Single projection for every owner card; views do not sort or format facts. */
export function projectOwnerDetails(input: {
  owner: ExecutionIndicator;
  integrations: readonly ProviderIntegration[];
  tools: readonly ExternalToolRow[];
  quota?: ProviderQuotaSnapshot;
  loadingProviders?: boolean;
  loadingQuota?: boolean;
  refreshing?: boolean;
  error?: string;
  now?: number;
}): OwnerDetailsView {
  const now = input.now ?? Date.now();
  const integrations = input.integrations.map((integration) => ({
    ...integration,
    methods: integration.methods.map((method) => {
      if (method.kind !== "external" || !method.source?.toolID) return method;
      const tool = input.tools.find((tool) =>
        tool.id === method.source?.toolID
      );
      if (!tool) return method;
      return {
        ...method,
        source: {
          ...method.source,
          state: tool.source.state,
          account: {
            email: tool.source.account?.email ?? method.source.account?.email,
            plan: tool.source.account?.plan ?? method.source.account?.plan,
            org: tool.source.account?.org ?? method.source.account?.org,
          },
        },
      };
    }),
  }));
  for (const tool of input.tools) {
    const id = `tool:${tool.id}`;
    if (
      integrations.some((row) =>
        row.methods.some((method) =>
          method.kind === "external" && method.source?.toolID === tool.id
        )
      )
    ) continue;
    if (tool.source.state !== "signed-in") continue;
    integrations.push({
      id,
      name: tool.name,
      methods: [],
      connections: [{
        kind: "credential",
        id: `tool:${tool.id}`,
        label: tool.name,
        method: "external",
        needsAuth: false,
        account: tool.source.account,
      }],
    });
  }
  const rows = integrations.map((integration) =>
    ownerProvider(
      integration,
      input.quota?.entries.find((row) => row.providerID === integration.id),
      input.loadingQuota === true,
      now,
    )
  ).sort((a, b) => a.name.localeCompare(b.name));
  const providers = rows.filter((row) => row.configured);
  const available = rows.filter((row) => !row.configured);
  return {
    owner: input.owner,
    sessions: input.owner.count === undefined
      ? undefined
      : countLabel(input.owner.count, "session"),
    source: input.owner.source,
    providers,
    available,
    otherQuotas: (input.quota?.entries ?? []).filter((entry) =>
      !integrations.some((row) => row.id === entry.providerID) &&
      (entry.state === "ready" || entry.state === "stale" ||
        entry.state === "expired")
    ).map((entry) =>
      ownerProvider(
        {
          id: entry.providerID,
          name: entry.label,
          methods: [],
          connections: [],
        },
        entry,
        input.loadingQuota === true,
        now,
      )
    ),
    availableLabel: countLabel(available.length, "available provider"),
    loadingProviders: input.loadingProviders === true,
    providersEmpty: rows.length === 0 && !input.loadingProviders &&
      !input.error,
    loadingQuota: input.loadingQuota === true,
    refreshing: input.refreshing === true,
    error: input.error,
    observedAt: input.quota?.observedAt,
    updated: input.quota
      ? `Updated ${age(input.quota.observedAt, now).spoken}`
      : "Usage not checked",
  };
}

export interface OwnerProviderInventory {
  list: ProviderList;
  tools: ProviderTools;
  changed(): Promise<void>;
  release(): void;
}
export interface OwnerDetails {
  view(): OwnerDetailsView | undefined;
  update(owner: ExecutionIndicator | undefined, scopeKey?: string): void;
  open(): void;
  close(): void;
  refresh(): Promise<void>;
  dispose(): void;
}
export function createOwnerDetails(o: {
  acquire(owner: ExecutionIndicator): OwnerProviderInventory | undefined;
  usage(
    owner: ExecutionIndicator,
    refresh: boolean,
    signal: AbortSignal,
  ): Promise<ProviderQuotaSnapshot>;
  factory?: StateFactory;
  now?: () => number;
}): OwnerDetails {
  const store = (o.factory ?? createState)({
    revision: 0,
    quota: undefined as ProviderQuotaSnapshot | undefined,
    loadingQuota: false,
    error: undefined as string | undefined,
  });
  let owner: ExecutionIndicator | undefined;
  let scope: string | undefined;
  let demanded = false, disposed = false, revision = 0;
  let inventory: OwnerProviderInventory | undefined;
  let controller: AbortController | undefined;
  let pending: Promise<void> | undefined;
  let forced = false, queuedRefresh = false;
  function retire() {
    revision++;
    controller?.abort();
    controller = undefined;
    inventory?.release();
    inventory = undefined;
    pending = undefined;
    forced = false;
    queuedRefresh = false;
  }
  function read(refresh: boolean): Promise<void> {
    if (!demanded || !owner || disposed) return Promise.resolve();
    if (pending) {
      if (refresh && !forced) queuedRefresh = true;
      return pending;
    }
    inventory ??= o.acquire(owner);
    controller ??= new AbortController();
    const captured = revision, target = owner, signal = controller.signal;
    const acquired = inventory;
    forced = refresh;
    // Reserve before publishing pending state so reentrant refreshes join.
    pending = Promise.resolve().then(async () => {
      try {
        do {
          if (captured !== revision || signal.aborted) return;
          store.update((s) => {
            s.loadingQuota = true;
            s.error = undefined;
          });
          const providers = forced
            ? Promise.resolve().then(() => acquired?.changed()).catch(() => {})
            : undefined;
          try {
            const quota = await o.usage(target, forced, signal);
            if (captured !== revision || signal.aborted) return;
            store.update((s) => {
              s.quota = quota;
            });
          } catch {
            if (captured !== revision || signal.aborted) return;
            store.update((s) => {
              s.error = "Usage unavailable";
            });
          } finally {
            await providers;
          }
          if (captured !== revision || signal.aborted || !queuedRefresh) break;
          queuedRefresh = false;
          forced = true;
        } while (true);
      } finally {
        if (captured === revision && !signal.aborted) {
          pending = undefined;
          forced = false;
          store.update((s) => {
            s.loadingQuota = false;
          });
        }
      }
    });
    return pending;
  }
  return {
    view() {
      void store.state.revision;
      if (!owner) return;
      const list = inventory?.list;
      return projectOwnerDetails({
        owner,
        integrations: list?.snapshot()?.choices.map((row) => row.integration) ??
          [],
        tools: inventory?.tools.state.rows ?? [],
        quota: store.state.quota,
        loadingProviders: list?.state.tag === "first-loading",
        loadingQuota: store.state.loadingQuota,
        refreshing: store.state.loadingQuota && store.state.quota !== undefined,
        error: list?.state.tag === "failed"
          ? "Providers unavailable"
          : list?.state.tag === "unsupported"
          ? list.state.reason
          : store.state.error,
        now: o.now?.(),
      });
    },
    update(next, scopeKey) {
      const key = JSON.stringify([
        next?.instance ?? "host",
        next?.generation,
        scopeKey,
      ]);
      owner = next;
      store.update((s) => {
        s.revision++;
      });
      if (scope === key) return;
      scope = key;
      retire();
      store.update((s) => {
        s.quota = undefined;
        s.error = undefined;
        s.loadingQuota = false;
      });
      if (demanded && next) void read(false);
    },
    open() {
      if (disposed) return;
      demanded = true;
      void read(false);
    },
    close() {
      demanded = false;
      retire();
      store.update((s) => {
        s.loadingQuota = false;
      });
    },
    refresh: () => read(true),
    dispose() {
      disposed = true;
      demanded = false;
      retire();
    },
  };
}
