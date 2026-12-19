// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";

Deno.test("account identity normalization accepts only bounded display fields", async () => {
  const { normalizeProviderAccount } = await import("../providers.ts");
  const email = "zoë@example.test";
  assertEquals(
    normalizeProviderAccount({
      email: ` ${email} `,
      plan: "x".repeat(300),
      org: "unsafe\u007ftext",
      access_token: "private",
    }),
    { email, plan: "x".repeat(256) },
  );
  for (
    const raw of [
      null,
      [],
      new Date(),
      Object.create({ email }),
      { email: 4, org: " ", plan: "\u0001" },
      { token: "private" },
    ]
  ) {
    assertEquals(normalizeProviderAccount(raw), undefined);
  }
});
