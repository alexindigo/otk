// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { requestRef } from "@otk/protocol";
import type { PathfinderRequest } from "@pathfinder/pathfinder";
import type { BootstrapRequests } from "./bootstrap.ts";
import { object } from "../ws/params.ts";

const invalid = () =>
  Response.json({
    t: "request.rejected",
    error: {
      code: "request.invalid",
      retry: "new-intent",
      diagnosticID: crypto.randomUUID(),
    },
  }, { status: 400, headers: { "Cache-Control": "no-store" } });

/** Deno's legacy request signal also aborts after a successful response. */
export function admissionSignal(
  raw: AbortSignal,
  completed?: Promise<void>,
): AbortSignal {
  if (!completed) return raw;
  const lease = new AbortController();
  let sent = false;
  const disconnected = () => {
    // Deno resolves completion before emitting its successful close abort.
    queueMicrotask(() => {
      if (!sent) lease.abort(raw.reason);
    });
  };
  void completed.then(() => {
    sent = true;
    raw.removeEventListener("abort", disconnected);
  }, (reason) => {
    raw.removeEventListener("abort", disconnected);
    lease.abort(reason);
  });
  if (raw.aborted) lease.abort(raw.reason);
  else raw.addEventListener("abort", disconnected, { once: true });
  return lease.signal;
}

/** Envelope parsing only; all lifetime, authorization and outcomes stay at their owners. */
export async function bootstrapAdmission(
  service: BootstrapRequests,
  method: string,
  request: PathfinderRequest,
): Promise<Response> {
  const raw = request._raw;
  const signal = admissionSignal(raw.signal, request.completed);
  let ref, input;
  try {
    if (raw.method === "GET") {
      ref = requestRef(parseJson(raw.headers.get("X-OTK-Request")!), true);
      input = null;
    } else {
      const body = object(await raw.json());
      ref = requestRef(body.ref, true);
      input = body.input;
    }
  } catch {
    return invalid();
  }
  return await service.admit(
    method,
    raw,
    ref,
    input,
    raw.headers.get("X-OTK-Receipt") ?? "",
    signal,
  );
}
export async function bootstrapEvents(
  service: BootstrapRequests,
  request: Request,
): Promise<Response> {
  let ref, after;
  try {
    const body = object(await request.json());
    ref = requestRef(body.ref, true);
    after = Number(body.after);
  } catch {
    return invalid();
  }
  return await service.events(
    request,
    ref,
    after,
    request.headers.get("X-OTK-Receipt") ?? "",
  );
}
