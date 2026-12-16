// SPDX-License-Identifier: LGPL-3.0-only
import type { TargetScope } from "@otk/protocol";
import type { TargetProvider, TargetRecord } from "@otk/target-contract";
import { removeSocketIfPresent } from "@otk/targets";
import type { TargetsFeature } from "./targets.ts";

export interface TargetBrokerProfile {
  readonly scope: TargetScope;
  readonly socketPath: string;
}

export interface TargetBrokerLease {
  readonly socketPath: string;
  close(): Promise<void>;
}

interface ActiveExec {
  readonly scope: TargetScope;
  readonly targetID: string;
  readonly abort: AbortController;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function resolveGranted(
  feature: TargetsFeature,
  scope: TargetScope,
  targetID: string,
):
  | {
    readonly ok: true;
    readonly target: TargetRecord;
    readonly provider: TargetProvider;
  }
  | { readonly ok: false; readonly response: Response } {
  const target = feature.getTarget(targetID);
  if (!target) {
    return {
      ok: false,
      response: errorResponse(`Target not found: ${targetID}`, 404),
    };
  }
  if (!feature.isGrantedLive(scope, targetID)) {
    return {
      ok: false,
      response: errorResponse(`Target access not granted: ${targetID}`, 403),
    };
  }
  const provider = feature.provider(target.provider);
  if (!provider) {
    return {
      ok: false,
      response: errorResponse(
        `Target provider unavailable: ${target.provider}`,
        503,
      ),
    };
  }
  return { ok: true, target, provider };
}

function ndjsonStream<T>(
  iterable: AsyncIterable<T>,
  onFinally?: () => void,
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const event of iterable) {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        }
        controller.close();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          controller.enqueue(
            encoder.encode(JSON.stringify({ t: "error", message }) + "\n"),
          );
          controller.close();
        } catch {
          // Stream already closed/cancelled by client.
        }
      } finally {
        onFinally?.();
      }
    },
    cancel() {
      onFinally?.();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/x-ndjson; charset=utf-8" },
  });
}

/** Transport-independent HTTP handler for container compute-target requests. */
export async function answerTargetBrokerRequest(
  request: Request,
  scope: TargetScope,
  feature: TargetsFeature,
  activeExecs: Set<ActiveExec>,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "GET" && path === "/ready") {
    return new Response("otk-targets-v1\n", { status: 200 });
  }

  if (request.method === "GET" && path === "/targets") {
    const granted = feature.targetsForScope(scope);
    const items = await Promise.all(
      granted.map(async (target) => {
        const provider = feature.provider(target.provider);
        const workspace = provider?.workspaceOf(target.config) ?? "";
        let state = "unknown";
        if (provider) {
          try {
            const st = await provider.status(target, request.signal);
            state = st.state;
          } catch {
            state = "error";
          }
        }
        return {
          id: target.id,
          label: target.label,
          state,
          workspace,
          capabilities: target.capabilities,
        };
      }),
    );
    return jsonResponse({ targets: items });
  }

  const parts = path.split("/").filter(Boolean);
  if (parts[0] !== "targets" || parts.length < 3) {
    return errorResponse("Unknown compute target broker route", 404);
  }
  const targetID = decodeSegment(parts[1]);
  if (!targetID) return errorResponse("Invalid target ID", 400);

  const admitted = resolveGranted(feature, scope, targetID);
  if (!admitted.ok) return admitted.response;
  const { target, provider } = admitted;
  const action = parts[2];

  try {
    if (request.method === "GET" && action === "status" && parts.length === 3) {
      const status = await provider.status(target, request.signal);
      return jsonResponse({
        id: status.id,
        state: status.state,
        workspace: status.workspace,
        ...(status.detail ? { detail: status.detail } : {}),
      });
    }

    if (request.method === "POST" && action === "start" && parts.length === 3) {
      if (!target.capabilities.lifecycle?.start || !provider.start) {
        return errorResponse("Target start capability is not enabled", 403);
      }
      await provider.start(target, request.signal);
      return jsonResponse({ ok: true });
    }

    if (request.method === "POST" && action === "stop" && parts.length === 3) {
      if (!target.capabilities.lifecycle?.stop || !provider.stop) {
        return errorResponse("Target stop capability is not enabled", 403);
      }
      await provider.stop(target, request.signal);
      return jsonResponse({ ok: true });
    }

    if (request.method === "POST" && action === "exec" && parts.length === 3) {
      let body: Record<string, unknown>;
      try {
        body = await request.json() as Record<string, unknown>;
      } catch {
        return errorResponse("Expected JSON body for exec", 400);
      }
      if (
        !Array.isArray(body.argv) || body.argv.length === 0 ||
        !body.argv.every((item) => typeof item === "string")
      ) {
        return errorResponse(
          "exec requires a non-empty string argv array",
          400,
        );
      }
      const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
      let env: Record<string, string> | undefined;
      if (body.env !== undefined) {
        if (
          typeof body.env !== "object" || body.env === null ||
          Array.isArray(body.env)
        ) {
          return errorResponse("exec env must be a string map", 400);
        }
        env = {};
        for (const [k, v] of Object.entries(body.env)) {
          if (typeof v !== "string") {
            return errorResponse(`exec env ${k} must be a string`, 400);
          }
          env[k] = v;
        }
      }
      const abort = new AbortController();
      const entry: ActiveExec = { scope, targetID, abort };
      activeExecs.add(entry);
      const onRequestAbort = () => abort.abort();
      if (request.signal.aborted) abort.abort();
      else {
        request.signal.addEventListener("abort", onRequestAbort, {
          once: true,
        });
      }

      const iterable = provider.exec(target, {
        argv: body.argv,
        cwd,
        env,
        signal: abort.signal,
      });
      return ndjsonStream(iterable, () => {
        activeExecs.delete(entry);
        request.signal.removeEventListener("abort", onRequestAbort);
        if (!abort.signal.aborted) abort.abort();
      });
    }

    if (request.method === "POST" && action === "sync" && parts.length === 3) {
      if (!request.body) {
        return errorResponse("sync requires a tar request body", 400);
      }
      const subdir = url.searchParams.get("subdir") || undefined;
      const result = await provider.sync(target, {
        subdir,
        stream: request.body,
        signal: request.signal,
      });
      return jsonResponse(result);
    }

    if (request.method === "GET" && action === "pull" && parts.length === 3) {
      const remotePath = url.searchParams.get("path");
      if (!remotePath) {
        return errorResponse("pull requires a path query parameter", 400);
      }
      const iterable = provider.pull(target, {
        path: remotePath,
        signal: request.signal,
      });
      return ndjsonStream(iterable);
    }

    if (action === "snapshots") {
      if (!provider.snapshots) {
        return errorResponse("Target provider does not support snapshots", 403);
      }
      if (request.method === "GET" && parts.length === 3) {
        if (!target.capabilities.snapshots?.list) {
          return errorResponse("Snapshot list capability is not enabled", 403);
        }
        const snapshots = await provider.snapshots.list(target, request.signal);
        return jsonResponse({ snapshots });
      }
      if (request.method === "POST" && parts.length === 3) {
        if (!target.capabilities.snapshots?.create) {
          return errorResponse(
            "Snapshot create capability is not enabled",
            403,
          );
        }
        const body = await request.json().catch(() => ({})) as Record<
          string,
          unknown
        >;
        if (typeof body.name !== "string" || !body.name.trim()) {
          return errorResponse("Snapshot create requires a name", 400);
        }
        const created = await provider.snapshots.create(
          target,
          body.name.trim(),
          request.signal,
        );
        return jsonResponse(created, 201);
      }
      if (
        request.method === "POST" && parts.length === 5 &&
        parts[4] === "revert"
      ) {
        if (!target.capabilities.snapshots?.revert) {
          return errorResponse(
            "Snapshot revert capability is not enabled",
            403,
          );
        }
        const name = decodeSegment(parts[3]);
        if (!name) return errorResponse("Invalid snapshot name", 400);
        await provider.snapshots.revert(target, name, request.signal);
        return jsonResponse({ ok: true });
      }
      if (request.method === "DELETE" && parts.length === 4) {
        if (!target.capabilities.snapshots?.delete) {
          return errorResponse(
            "Snapshot delete capability is not enabled",
            403,
          );
        }
        const name = decodeSegment(parts[3]);
        if (!name) return errorResponse("Invalid snapshot name", 400);
        await provider.snapshots.delete(target, name, request.signal);
        return jsonResponse({ ok: true });
      }
    }

    return errorResponse("Unknown compute target broker operation", 404);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(message, 500);
  }
}

/** One service lifetime owns all container Unix-socket broker endpoints. */
export class TargetBroker {
  readonly #leases = new Set<TargetBrokerLease>();
  readonly #activeExecs = new Set<ActiveExec>();
  #closed = false;

  constructor(readonly feature: TargetsFeature) {
    feature.setHooks({
      onRevoke: (scope, targetID) => this.cancelScopeTarget(scope, targetID),
      onRemove: (targetID) => this.cancelTarget(targetID),
    });
  }

  cancelScopeTarget(scope: TargetScope, targetID: string): void {
    for (const active of this.#activeExecs) {
      if (
        active.targetID === targetID &&
        active.scope.kind === scope.kind &&
        active.scope.id === scope.id
      ) {
        active.abort.abort();
      }
    }
  }

  cancelTarget(targetID: string): void {
    for (const active of this.#activeExecs) {
      if (active.targetID === targetID) {
        active.abort.abort();
      }
    }
  }

  async open(profile: TargetBrokerProfile): Promise<TargetBrokerLease> {
    if (this.#closed) throw new Error("Compute target broker is stopping");
    const { scope, socketPath } = profile;
    await removeSocketIfPresent(socketPath);
    const shutdown = new AbortController();
    const server = Deno.serve(
      {
        transport: "unix",
        path: socketPath,
        signal: shutdown.signal,
        onListen() {},
      },
      (request) =>
        answerTargetBrokerRequest(
          request,
          scope,
          this.feature,
          this.#activeExecs,
        ),
    );
    await Deno.chmod(socketPath, 0o600);
    let closed: Promise<void> | undefined;
    const stop = async () => {
      shutdown.abort();
      await server.finished;
      await removeSocketIfPresent(socketPath);
    };
    const lease: TargetBrokerLease = {
      socketPath,
      close: () => {
        this.#leases.delete(lease);
        return closed ??= stop();
      },
    };
    if (this.#closed) {
      await lease.close();
      throw new Error("Compute target broker is stopping");
    }
    this.#leases.add(lease);
    return lease;
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const active of this.#activeExecs) active.abort.abort();
    this.#activeExecs.clear();
    const leases = [...this.#leases];
    this.#leases.clear();
    await Promise.all(leases.map((lease) => lease.close()));
  }
}
