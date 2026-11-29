// SPDX-License-Identifier: LGPL-3.0-only
export type PodmanRunner = (
  args: readonly string[],
  options?: { stdin?: string; signal?: AbortSignal },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The only Podman process boundary. No shell or implicit environment values in argv. */
export function spawnPodman(
  args: readonly string[],
  options: Pick<Deno.CommandOptions, "stdin" | "stderr" | "signal">,
): Deno.ChildProcess {
  // Podman treats a systemd service as the lifetime owner of conmon and
  // pasta. Give new container processes their own user scope so stopping
  // OTK's service does not kill either of them. Wait/exec stay OTK-owned.
  if (
    (args[0] === "run" || args[0] === "start") && Deno.env.get("INVOCATION_ID")
  ) {
    return new Deno.Command("systemd-run", {
      args: ["--user", "--scope", "--quiet", "--", "podman", ...args],
      ...options,
      stdout: "piped",
    }).spawn();
  }
  return new Deno.Command("podman", {
    args: [...args],
    ...options,
    stdout: "piped",
  }).spawn();
}

export const runPodman: PodmanRunner = async (args, options = {}) => {
  const child = spawnPodman(args, {
    stdin: options.stdin === undefined ? "null" : "piped",
    stderr: "piped",
    signal: options.signal,
  });
  const feed = async () => {
    if (options.stdin === undefined) return;
    const writer = child.stdin.getWriter();
    try {
      await writer.write(new TextEncoder().encode(options.stdin));
    } finally {
      await writer.close();
    }
  };
  const [output, input] = await Promise.allSettled([child.output(), feed()]);
  if (output.status === "rejected") throw output.reason;
  const { code, stdout, stderr } = output.value;
  if (code === 0 && input.status === "rejected") throw input.reason;
  const decoder = new TextDecoder();
  return {
    code,
    stdout: decoder.decode(stdout),
    stderr: decoder.decode(stderr),
  };
};
