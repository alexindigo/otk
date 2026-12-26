// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, PipeInput, Process, ProcessInput } from "@otk/contract";

/** A process facet over local processes. The place has its own environment;
 * the environment of this process never reaches a child. */
export function localPlace(placeEnv: Record<string, string>) {
  const children = new Map<string, Deno.ChildProcess>();
  const inputs: PipeInput[] = [];
  let count = 0;

  function start(input: PipeInput, signal: AbortSignal) {
    signal.throwIfAborted();
    inputs.push(input);
    const env = { ...placeEnv };
    for (const name of input.unset ?? []) delete env[name];
    const child = new Deno.Command(input.argv[0], {
      args: input.argv.slice(1),
      cwd: input.cwd ?? placeEnv.HOME,
      env: { ...env, ...input.env },
      clearEnv: true,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const handle = `local:${++count}`;
    children.set(handle, child);
    const stop = () => {
      try {
        child.kill("SIGTERM");
      } catch { /* Already gone. */ }
    };
    signal.addEventListener("abort", stop, { once: true });
    void child.status.then(() => signal.removeEventListener("abort", stop));
    return { handle, child };
  }
  function owned(handle: string) {
    const child = children.get(handle);
    if (!child) {
      throw { outcome: "rejected", code: "not-owned", text: "Not owned" };
    }
    return child;
  }

  const process = {
    pipe(input: PipeInput, { signal }: Call) {
      return Promise.resolve().then(() => {
        const { handle, child } = start(input, signal);
        return {
          handle,
          stdin: child.stdin,
          stdout: child.stdout,
          stderr: child.stderr,
        };
      });
    },
    async run({ stdin, ...input }: ProcessInput, { signal }: Call) {
      const { handle, child } = start(input, signal);
      const writer = child.stdin.getWriter();
      try {
        if (stdin) await writer.write(stdin);
        await writer.close();
      } catch { /* The child closed its input. */ }
      return { handle };
    },
    output({ handle }: { handle: string }) {
      const { stdout, stderr } = owned(handle);
      return Promise.resolve({ stdout, stderr });
    },
    async wait({ handle }: { handle: string }) {
      const { code } = await owned(handle).status;
      return { code };
    },
    signal({ handle, signal }: { handle: string; signal: string }) {
      try {
        owned(handle).kill(`SIG${signal}` as Deno.Signal);
      } catch { /* Already gone. */ }
      return Promise.resolve({});
    },
    env: ({ name }: { name: string }) =>
      Promise.resolve({ value: placeEnv[name] }),
    async which({ name }: { name: string }) {
      const { code, stdout } = await new Deno.Command("sh", {
        args: ["-c", 'command -v "$1"', "sh", name],
        env: placeEnv,
        clearEnv: true,
      }).output();
      const path = new TextDecoder().decode(stdout).trim();
      return code === 0 && path ? { path } : {};
    },
    state: () => Promise.reject(new Error("Unused")),
    owned: () => Promise.resolve({ items: [...children.keys()] }),
    spawn: () => Promise.reject(new Error("Unused")),
    adopt: () => Promise.reject(new Error("Unused")),
  };
  return { process: process satisfies Process, placeEnv, inputs, children };
}
