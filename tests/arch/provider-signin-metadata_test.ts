// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";

/** The integration summary and catalog endpoints are sufficient; the raw
 * credential-list call and credential files are never provider-settings inputs. */
function readsProviderSecrets(source: string): boolean {
  return /\bcredential\s*\.\s*list\s*\(|\/api\/credential\b|(?:auth\.json|opencode\.db)|\b(?:readTextFile|readFile|openSync|DatabaseSync)\s*\(/
    .test(source);
}

Deno.test("provider settings use credential-free metadata only", async () => {
  for (
    const path of [
      "core/features/providers.ts",
      "core/features/provider-signin-method.ts",
      "packages/client/providers.ts",
      "packages/ui/features/provider-settings.tsx",
      "packages/harness-opencode-v2-server/providers.ts",
      "packages/store/features/provider-signins.ts",
    ]
  ) {
    assertEquals(
      readsProviderSecrets(await Deno.readTextFile(path)),
      false,
      path,
    );
  }
  assertEquals(readsProviderSecrets("api.integration.list(location)"), false);
  assertEquals(readsProviderSecrets("api.credential.list({})"), true);
  assertEquals(readsProviderSecrets('Deno.readTextFile("auth.json")'), true);
});
