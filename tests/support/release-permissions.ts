// SPDX-License-Identifier: LGPL-3.0-only

/** The permissions of the released binary, read from its compile recipe. */
export async function releasePermissions(): Promise<string[]> {
  const recipe = await Deno.readTextFile(
    new URL("../../scripts/compile.sh", import.meta.url),
  );
  const compile = recipe.slice(recipe.indexOf("deno compile "));
  const found = compile.match(/--allow-[^\s\\]+/g);
  if (!found) throw new Error("The compile recipe grants no permissions");
  return ["--no-prompt", ...found];
}
