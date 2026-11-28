// SPDX-License-Identifier: LGPL-3.0-only
export type PodmanRunner = (
  args: readonly string[],
  options?: { stdin?: string; signal?: AbortSignal },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The only Podman process boundary. No shell or implicit environment values in argv. */
export const runPodman: PodmanRunner = async (args, options = {}) => {
  const child = new Deno.Command("podman", {
    args: [...args],
    stdin: options.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
    signal: options.signal,
  }).spawn();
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
