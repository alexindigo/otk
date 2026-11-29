// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";

type Phase =
  | "spawn"
  | "port"
  | "health"
  | "location"
  | "tools"
  | "event"
  | "agents"
  | "models";

/** Phase details are fixture literals and HTTP statuses, never request/response bytes. */
export class NativeStartupFailure extends Error {}

export function nativeStartupPath(root: string): string {
  return join(
    Deno.env.get("OTK_TEST_LOG_ROOT") ?? root,
    "native-startup.jsonl",
  );
}

export class NativeStartup {
  pid?: number;
  readonly #path: string;
  constructor(
    root: string,
    readonly version: string,
    readonly directory: string,
    pid?: number,
  ) {
    this.#path = nativeStartupPath(root);
    this.pid = pid;
  }

  async phase<T>(
    phase: Phase,
    stage: string,
    run: (observe: typeof fetch) => T | Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const start = performance.now();
    const write = (status: "started" | "ok" | "failed", detail: string) => {
      const elapsedMs = performance.now() - start;
      Deno.writeTextFileSync(
        this.#path,
        JSON.stringify({
          version: this.version,
          directory: this.directory,
          pid: this.pid,
          phase,
          elapsedMs,
          status,
          detail,
        }) + "\n",
        { append: true },
      );
      return elapsedMs;
    };
    write("started", stage);
    let http: number | undefined;
    const detail = () => http === undefined ? stage : `${stage}; HTTP ${http}`;
    let result: T;
    try {
      signal?.throwIfAborted();
      result = await run(async (input, init) => {
        const response = await fetch(input, init);
        http = response.status;
        return response;
      });
      signal?.throwIfAborted();
    } catch (error) {
      const reason = error instanceof NativeStartupFailure
        ? error.message
        : signal?.aborted || (error instanceof DOMException &&
            error.name === "TimeoutError") ||
            (phase === "port" && error instanceof Error &&
              error.message ===
                "Cleanup timed out: owned listener announcement")
        ? "deadline expired"
        : phase === "port"
        ? "child failed before announcing"
        : error instanceof Deno.errors.NotFound
        ? "file not found"
        : error instanceof SyntaxError
        ? "invalid JSON"
        : http !== undefined && http >= 400
        ? "request rejected"
        : http !== undefined
        ? "response processing failed"
        : "operation failed before a response";
      const failure = `${detail()}; ${reason}`;
      const elapsedMs = write("failed", failure);
      throw new Error(
        `Native ${phase} after ${Math.round(elapsedMs)}ms: ${failure}`,
        { cause: error instanceof NativeStartupFailure ? error : undefined },
      );
    }
    write("ok", detail());
    return result;
  }
}
