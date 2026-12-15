// SPDX-License-Identifier: LGPL-3.0-only
import { dirname, join } from "@std/path";
import { FakeLlm } from "./fake-llm.ts";
import { nativeFixtureEnv } from "./native-environment.ts";
import { OpencodeTest } from "./opencode.ts";
import { OpencodeV2Test } from "./opencode-v2.ts";
import {
  nativeVersion,
  providerCachePath,
  validateProviderCache,
} from "./provider-cache.ts";
import { resources, withResources } from "./resources.ts";

/** Task prerequisite, never a lazy registry fallback in an isolated fixture. */
export async function prepareProviderCache(): Promise<void> {
  const target = providerCachePath();
  await Deno.mkdir(dirname(target), { recursive: true });
  await withResources("prepare native provider dependencies", async () => {
    // Keep the inode: unlinking a lock file can let a third runner bypass waiters.
    // The kernel releases this lock even if the preparing process exits abruptly.
    const lock = await Deno.open(target + ".lock", {
      create: true,
      write: true,
    });
    resources().defer("cache preparation lock", () => lock.close());
    await lock.lock(true);
    // Recheck after joining an independent task's preparation.
    try {
      await Deno.stat(target);
      await validateProviderCache(target);
      console.info("Prepared provider cache:", target);
      return;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const stage = await Deno.makeTempDir({
      dir: dirname(target),
      prefix: ".provider-cache-",
    });
    resources().defer("cache preparation staging", async () => {
      try {
        await Deno.remove(stage, { recursive: true });
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    });
    console.info("Preparing provider cache:", target);
    const fake = new FakeLlm();
    if (nativeVersion.startsWith("2.")) {
      const oc = await OpencodeV2Test.start(fake);
      await oc.stop();
      await Deno.writeTextFile(
        join(stage, "ready.json"),
        JSON.stringify({
          opencode: nativeVersion,
          provider: "bundled-openai-compatible",
        }),
      );
      await validateProviderCache(stage);
      await Deno.rename(stage, target);
      return;
    }
    const oc = await OpencodeTest.start(fake, {}, {
      packageCache: false,
      // The cache qualification supplies its own registry and install cache.
      // Only these fixture inputs cross into the native package installer.
      env: nativeFixtureEnv({
        npm_config_registry: Deno.env.get("OTK_TEST_PROVIDER_NPM_REGISTRY"),
        npm_config_cache: Deno.env.get("OTK_TEST_PROVIDER_NPM_CACHE"),
        npm_config_offline: Deno.env.get("OTK_TEST_PROVIDER_NPM_OFFLINE"),
      }, {}),
      async prepare(oc) {
        const directory = join(oc.directory, ".opencode/tools");
        await Deno.mkdir(directory, { recursive: true });
        await Deno.writeTextFile(
          join(directory, "cache_probe.ts"),
          "export default {description:'Prepared package probe',args:{},async execute(){return 'Ready'}};",
        );
      },
    });
    await oc.stop();
    await Deno.mkdir(join(stage, "dependencies"));
    const origin = join(oc.root, "config/opencode");
    for (const name of ["package.json", "package-lock.json", "node_modules"]) {
      const result = await new Deno.Command("/usr/bin/cp", {
        args: ["-a", join(origin, name), join(stage, "dependencies", name)],
        signal: AbortSignal.timeout(30_000),
      }).output();
      if (!result.success) {
        throw new Error(new TextDecoder().decode(result.stderr));
      }
    }
    await Deno.writeTextFile(
      join(stage, "ready.json"),
      JSON.stringify({ opencode: nativeVersion }),
    );
    await validateProviderCache(stage);
    await Deno.rename(stage, target);
  });
  console.info("Prepared provider cache:", target);
}

if (import.meta.main) await prepareProviderCache();
