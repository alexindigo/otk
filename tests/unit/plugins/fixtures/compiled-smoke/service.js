// SPDX-License-Identifier: LGPL-3.0-only
// @ts-check
/** @param {() => unknown | Promise<unknown>} run */
async function denied(run) {
  try {
    await run();
    return false;
  } catch (error) {
    return error instanceof Deno.errors.NotCapable ||
      error instanceof Deno.errors.PermissionDenied;
  }
}
/** @param {import("../../../../../core/plugins/rpc.ts").PluginContext} ctx */
export async function activate(ctx) {
  await ctx.sessionData.set("smoke", {
    frozen: Object.isFrozen(ctx),
    env: await denied(() => Deno.env.get("HOME")),
    read: await denied(() => Deno.readTextFile("/outside-otk-smoke.txt")),
    net: await denied(() => fetch("http://127.0.0.1:45678")),
  });
}
