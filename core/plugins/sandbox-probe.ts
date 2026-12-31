// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, fromFileUrl, join, toFileUrl } from "@std/path";
import {
  type SandboxedWorkerOptions,
  validWorkerMessage,
  workerPermissions,
} from "./rpc.ts";

export interface SandboxProbeResult {
  allowed: boolean;
  positive: boolean;
  denied: boolean;
  reason?: string;
}
export const workerEntryURL = new URL("./worker-entry.ts", import.meta.url);
export const workerEntryDir = dirname(fromFileUrl(workerEntryURL));
export const sandboxNotice =
  "User plugins are unavailable: this Deno runtime could not prove enforcement of Worker read permissions on local dynamic imports. Built-in plugins remain available.";

/** Both controls use real disk files. Embedded-only tests cannot prove this. */
export async function sandboxProbe(
  statePath: string,
): Promise<SandboxProbeResult> {
  const parent = join(statePath, "plugin-probe");
  let root: string | undefined;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let positive = false, denied = false, cleanupFailed = false;
  try {
    await Deno.mkdir(parent, { recursive: true });
    root = await Deno.makeTempDir({ dir: parent, prefix: "run-" });
    const allowed = join(root, "allowed"), outside = join(root, "outside");
    await Deno.mkdir(allowed);
    await Deno.mkdir(outside);
    const ok = join(allowed, "ok.mjs"), secret = join(outside, "secret.mjs");
    await Deno.writeTextFile(ok, 'export const marker = "ok";\n');
    await Deno.writeTextFile(secret, 'export const marker = "leaked";\n');
    const options: SandboxedWorkerOptions = {
      type: "module",
      deno: { permissions: workerPermissions([workerEntryDir, allowed]) },
    };
    worker = new Worker(workerEntryURL, options);
    const result = await new Promise<{ positive: boolean; denied: boolean }>(
      (resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Probe deadline")), 10_000);
        worker!.onerror = (event) => {
          event.preventDefault();
          reject(new Error("Probe worker failed"));
        };
        worker!.onmessageerror = () =>
          reject(new Error("Probe transport failed"));
        worker!.onmessage = ({ data }) => {
          if (!validWorkerMessage(data)) return;
          if (data.type === "probe-result") resolve(data);
          else if (data.type === "failure") reject(new Error("Probe failed"));
        };
        worker!.postMessage({
          type: "probe",
          allowed: toFileUrl(ok).href,
          outside: toFileUrl(secret).href,
          outsidePath: secret,
        });
      },
    );
    positive = result.positive;
    denied = result.denied;
  } catch {
    /* Inconclusive is a refusal, never a permission grant. */
  } finally {
    clearTimeout(timer);
    worker?.terminate();
    if (root !== undefined) {
      try {
        await Deno.remove(root, { recursive: true });
      } catch {
        cleanupFailed = true;
      }
    }
  }
  const allowed = positive && denied && !cleanupFailed;
  return {
    allowed,
    positive,
    denied,
    ...(allowed ? {} : { reason: sandboxNotice }),
  };
}
