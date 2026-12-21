// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { dirname } from "@std/path";
import { setTimeout as delay } from "node:timers/promises";
import { verificationCause, VerificationUnavailable } from "./verification.ts";

export class RegistrationMismatch extends Error {}

export type Registration = {
  id: string;
  url: string;
  version: string;
  password: string;
  pid: number;
};

async function recordedRegistration(
  path: string,
  url: string,
  password: string,
  expectedVersion: string | undefined,
): Promise<Registration> {
  let previous: Registration | null;
  try {
    previous = parseJson(await Deno.readTextFile(path));
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.IsADirectory || error instanceof SyntaxError
    ) {
      throw new RegistrationMismatch(
        "Missing or malformed container registration",
      );
    }
    throw new VerificationUnavailable(
      "Cannot read the recorded container registration",
    );
  }
  if (
    previous?.url !== url || previous?.password !== password ||
    (expectedVersion === undefined
      ? !bundledVersion(previous?.version)
      : previous?.version !== expectedVersion) ||
    typeof previous?.id !== "string" || !/^[\da-f-]{36}$/.test(previous.id) ||
    !Number.isSafeInteger(previous.pid) || previous.pid <= 0
  ) {
    throw new RegistrationMismatch(
      "Container registration does not match its launch",
    );
  }
  return previous;
}

function validVersion(version: unknown): version is string {
  return typeof version === "string" &&
    /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version);
}

function bundledVersion(version: unknown): version is string {
  return validVersion(version) && /^2\.\d+\.\d+/.test(version);
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500 && status <= 599;
}

export async function removeFile(path: string): Promise<void> {
  try {
    await Deno.remove(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

export async function writePrivate(
  path: string,
  text: string,
  mode = 0o600,
): Promise<void> {
  const temp = await Deno.makeTempFile({
    dir: dirname(path),
    prefix: ".write-",
  });
  try {
    await Deno.writeTextFile(temp, text);
    await Deno.chmod(temp, mode);
    await Deno.rename(temp, path);
  } finally {
    await removeFile(temp);
  }
}

export async function register(
  path: string,
  url: string,
  password: string,
  expectedVersion: string | undefined,
  signal: AbortSignal,
  timeout: number,
  fetcher: typeof fetch,
  verifyExisting = false,
  redact: (text: string) => string = (text) => text,
): Promise<Registration> {
  const previous = verifyExisting
    ? await recordedRegistration(path, url, password, expectedVersion)
    : undefined;
  const requiredVersion = previous?.version ?? expectedVersion;
  const deadline = performance.now() + timeout;
  const authorization = `Basic ${btoa(`opencode:${password}`)}`;
  let reason = "probe deadline expired";
  let cause: Error | undefined;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const request = AbortSignal.any([
      signal,
      AbortSignal.timeout(
        Math.max(1, Math.min(1000, Math.ceil(deadline - performance.now()))),
      ),
    ]);
    let response: Response | undefined;
    cause = undefined;
    try {
      response = await fetcher(`${url}/api/info`, {
        headers: { authorization },
        signal: request,
        redirect: "error",
      });
    } catch (error) {
      signal.throwIfAborted();
      if (!request.aborted) cause = verificationCause(error, redact);
    }
    if (signal.aborted) {
      await response?.body?.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    if (!response) {
      reason = request.aborted ? "probe timed out" : "probe transport failed";
    } else if (response.ok) {
      const info = await response.json().catch(() => undefined);
      signal.throwIfAborted();
      reason = request.aborted ? "probe timed out" : "invalid probe response";
      const version = info?.version;
      if (
        !request.aborted && requiredVersion === undefined &&
        typeof version === "string" && !bundledVersion(version)
      ) {
        throw new RegistrationMismatch("Bundled runtime must be 2.x");
      }
      if (
        !request.aborted && requiredVersion !== undefined &&
        typeof version === "string" && (!previous || validVersion(version)) &&
        version !== requiredVersion
      ) {
        throw new RegistrationMismatch(
          `Container opencode must be ${requiredVersion}`,
        );
      }
      if (
        !request.aborted && typeof version === "string" &&
        (requiredVersion === undefined
          ? bundledVersion(version)
          : version === requiredVersion) &&
        Number.isSafeInteger(info.pid) && info.pid > 0
      ) {
        if (previous) {
          if (info.pid !== previous.pid) {
            throw new RegistrationMismatch(
              "Container registration does not match its process",
            );
          }
          return previous;
        }
        // Foreground V2 doesn't publish an ID. As with --service, this
        // registration owns a fresh UUID. Stock discovery probes version/PID.
        const record = {
          id: crypto.randomUUID(),
          version,
          url,
          pid: info.pid,
          password,
        };
        await writePrivate(path, JSON.stringify(record));
        return record;
      }
    } else {
      await response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      reason = `probe returned HTTP ${response.status}`;
      if (
        previous && (response.status === 401 || response.status === 403)
      ) {
        throw new RegistrationMismatch(
          "Container did not authenticate its registration",
        );
      }
      if (previous && !retryableStatus(response.status)) {
        throw new Error(`Container registration ${reason}`);
      }
    }
    await delay(
      Math.max(1, Math.min(250, deadline - performance.now())),
      undefined,
      { signal },
    );
  }
  signal.throwIfAborted();
  throw new VerificationUnavailable(
    `Timed out waiting for container registration: ${reason}${
      cause ? ` (${cause.message})` : ""
    }`,
    { cause },
  );
}
