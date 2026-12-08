// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";
import { config, start } from "../../main.ts";

function fenceRegistration(endpoint: string, id: string, port: string) {
  const nativeFetch = globalThis.fetch;
  const NativeCommand = Deno.Command;
  let faulted = false;
  let recheckedPublication = false;
  let release: Promise<number | null> | undefined;
  // Observe the real Podman call without changing its arguments or results.
  Deno.Command = class extends NativeCommand {
    constructor(command: string | URL, options?: Deno.CommandOptions) {
      super(command, options);
      const args = options?.args;
      if (
        faulted && command === "podman" && args?.length === 3 &&
        args[0] === "port" && args[1] === id && args[2] === port
      ) recheckedPublication = true;
    }
  };
  globalThis.fetch = async function fetchWithRegistrationFence(input, init) {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ??
      (input instanceof Request ? input.method : "GET");
    if (url === endpoint && method === "GET") {
      // A one-shot 503 would pass on an in-attempt poll. Keep failing until
      // OTK re-proves the published port of this exact full container ID.
      if (!recheckedPublication) {
        if (!faulted) {
          console.info("First registration probe returned HTTP 503");
        }
        faulted = true;
        return new Response(null, { status: 503 });
      }
      if (!release) {
        console.info("Registration retry held after Podman proof");
        release = Deno.stdin.read(new Uint8Array(1));
      }
      await release;
    }
    return await nativeFetch(input, init);
  };
}

async function main([endpoint, id, port]: string[]) {
  assert(endpoint && /^[0-9a-f]{64}$/.test(id) && /^\d+\/tcp$/.test(port));
  fenceRegistration(endpoint, id, port);
  const lifetime = new AbortController();
  function shutdown() {
    lifetime.abort();
  }
  Deno.addSignalListener("SIGTERM", shutdown);
  try {
    const app = await start(config(), undefined, lifetime.signal);
    try {
      await app.server.finished;
    } finally {
      await app.stop();
    }
  } finally {
    Deno.removeSignalListener("SIGTERM", shutdown);
  }
}

if (import.meta.main) await main(Deno.args);
