// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  collectProviderUsage,
  normalizeClaudeOAuthUsage,
  normalizeCodexUsage,
  normalizeOpenCodeUsageLimits,
  parseUsageCredential,
  quotaTokenExpired,
  readProviderHomeFile,
} from "../provider-usage.ts";
import {
  mergeProviderAccountIdentity,
  metadataAccountIdentity,
  parseClaudeAccountJson,
  readNativeCredentialIdentities,
} from "../credential-identity.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";

Deno.test("identity metadata and Claude account parsing expose only sanitized display fields", () => {
  assertEquals(
    metadataAccountIdentity({
      email: " a@example.test ",
      plan: " pro ",
      orgName: " Org ",
      access: "secret",
      accountID: "private-id",
    }),
    { email: "a@example.test", plan: "pro", org: "Org" },
  );
  assertEquals(
    metadataAccountIdentity(Object.create({ email: "inherited" })),
    undefined,
  );
  assertEquals(
    mergeProviderAccountIdentity({ email: "current@example.test" }, {
      email: "old@example.test",
      plan: "Max",
      org: "Org",
    }),
    { email: "current@example.test", plan: "Max", org: "Org" },
  );
  assertEquals(
    metadataAccountIdentity({ email: "bad\nmail", org: "x".repeat(300) }),
    { org: "x".repeat(256) },
  );
  assertEquals(
    parseClaudeAccountJson(JSON.stringify({
      oauthAccount: {
        emailAddress: " claude@example.test ",
        planDisplayName: " Max ",
        billingType: "ignored",
        organizationName: " Org ",
        accessToken: "secret",
      },
    })),
    { email: "claude@example.test", plan: "Max", org: "Org" },
  );
  assertEquals(
    parseClaudeAccountJson('{"oauthAccount":{"billingType":"team"}}'),
    { plan: "team" },
  );
  assertEquals(
    parseClaudeAccountJson('{"oauthAccount":{"rateLimitTier":"tier"}}'),
    { plan: "tier" },
  );
  assertEquals(
    parseClaudeAccountJson(
      '{"oauthAccount":{"emailAddress":"bad\\u0000email"}}',
    ),
    undefined,
  );
  for (const raw of ["null", "[]", "not-json", '{"oauthAccount":[]}']) {
    assertEquals(parseClaudeAccountJson(raw), undefined);
  }
});

Deno.test("quota normalizers use stock shapes, clamp percentages and discard raw secrets", () => {
  const now = 1_000;
  const console = normalizeOpenCodeUsageLimits({
    workspace: { id: "private", usageURL: "secret" },
    go: {
      rolling: { percent: 42, resetsAt: 10_000 },
      weekly: { percent: 104, resetsAt: 20_000, limited: true },
      monthly: { percent: -2 },
    },
    budgets: [{ spent: 3.25, limit: 10, scope: "combined", resetsAt: 30_000 }],
    authorization: "secret",
  }, now);
  assertEquals(console.windows.map((row) => row.usedPercent), [42, 100, 0]);
  assertEquals(console.windows[1].detail, "Rate limited");
  assertEquals(console.budgets?.[0], {
    id: "budget-0",
    label: "Shared monthly budget",
    spent: 3.25,
    limit: 10,
    currency: "USD",
    scope: "combined",
    resetsAt: 30_000,
  });
  assert(!JSON.stringify(console).includes("secret"));
  const claude = normalizeClaudeOAuthUsage({
    five_hour: { utilization: 31, resets_at: "2027-01-01T10:00:00Z" },
    seven_day: { utilization: 52 },
    seven_day_opus: { utilization: 9 },
    seven_day_sonnet: { utilization: 10 },
    extra_usage: { used_credits: 123, monthly_limit: 1000 },
  }, now);
  assertEquals(claude.windows.length, 4);
  assertEquals(claude.windows[0].resetsAt, Date.parse("2027-01-01T10:00:00Z"));
  assertEquals(claude.budgets?.[0].spent, 1.23);
  const codex = normalizeCodexUsage({
    plan_type: "pro",
    rate_limit: {
      primary_window: { used_percent: 99, reset_at: 100 },
      secondary_window: { used_percent: 20, reset_after_seconds: 40 },
    },
    credits: { balance: "12.50" },
  }, now);
  assertEquals(codex.plan, "pro");
  assertEquals(codex.windows.map((row) => row.resetsAt), [100_000, 41_000]);
  assertEquals(codex.detail, "Credits remaining: 12.5");
  assertEquals(codex.budgets, undefined);
  for (
    const normalize of [
      normalizeOpenCodeUsageLimits,
      normalizeClaudeOAuthUsage,
      normalizeCodexUsage,
    ]
  ) {
    assertEquals(normalize(null, now).state, "unavailable");
    assertEquals(
      normalize(Object.create({ budgets: [] }), now).state,
      "unavailable",
    );
  }
  assertEquals(
    normalizeClaudeOAuthUsage({ five_hour: { utilization: Infinity } }, now)
      .state,
    "unavailable",
  );
  assertEquals(
    normalizeCodexUsage({
      rate_limit: { primary_window: { used_percent: NaN } },
    }, now).state,
    "unavailable",
  );
  assertEquals(
    parseUsageCredential({
      type: "oauth",
      access: "fixture",
      metadata: { accountID: "bad\nheader" },
    })?.accountID,
    undefined,
  );
  assertEquals(quotaTokenExpired(now, now), true);
  assertEquals(quotaTokenExpired(now + 1, now), false);
});

async function fixture(expires: number) {
  const root = await tempDir("provider-quota-");
  const path = `${root}/native.db`;
  const sql = new DatabaseSync(path);
  sql.exec(
    "CREATE TABLE credential(id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)",
  );
  const insert = sql.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?)");
  insert.run(
    "console",
    "opencode",
    1,
    1,
    JSON.stringify({
      type: "oauth",
      access: "console-secret",
      expires,
      metadata: { email: "console@example.test", orgName: "Org" },
    }),
  );
  insert.run(
    "codex",
    "openai",
    1,
    1,
    JSON.stringify({
      type: "oauth",
      access: "codex-secret",
      refresh: "refresh-secret",
      expires,
      metadata: { accountID: "account-fixture", plan: "pro" },
    }),
  );
  insert.run(
    "inactive",
    "openai",
    0,
    2,
    JSON.stringify({
      type: "oauth",
      access: "wrong-account",
      expires: expires + 100_000_000,
    }),
  );
  sql.close();
  await Deno.mkdir(`${root}/.claude`);
  await Deno.writeTextFile(
    `${root}/.claude/.credentials.json`,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "claude-secret",
        refreshToken: "refresh-secret",
        expiresAt: expires,
      },
    }),
  );
  await Deno.writeTextFile(
    `${root}/.claude.json`,
    JSON.stringify({ oauthAccount: { emailAddress: "claude@example.test" } }),
  );
  const files = {
    local: ({ path }: { path: string }) => Promise.resolve({ path }),
    shared: () => Promise.resolve({}),
  };
  return { root, path, files, native: { path, files } };
}

test("expired tokens never fetch, refresh or mutate; near-expiry Console cannot induce native refresh", async () => {
  const f = await fixture(1000);
  const before = await Deno.readFile(f.path);
  const credentialBefore = await Deno.readTextFile(
    `${f.root}/.claude/.credentials.json`,
  );
  let calls = 0;
  const source = {
    ...f,
    home: f.root,
    now: () => 1000,
    nativeLimits: () => {
      calls++;
      return Promise.resolve({ budgets: [] });
    },
    fetch: (() => {
      calls++;
      throw new Error("Unexpected fetch");
    }) as typeof fetch,
  };
  const snapshot = await collectProviderUsage(
    source,
    new AbortController().signal,
  );
  assertEquals(snapshot.entries.map((row) => row.state), [
    "expired",
    "expired",
    "expired",
  ]);
  assertEquals(calls, 0);
  assertEquals(await Deno.readFile(f.path), before);
  assertEquals(
    await Deno.readTextFile(`${f.root}/.claude/.credentials.json`),
    credentialBefore,
  );
  const future = await fixture(2000);
  const near = await collectProviderUsage({
    ...source,
    ...future,
    home: future.root,
    fetch: (() =>
      Promise.resolve(
        Response.json({
          five_hour: { utilization: 5 },
          rate_limit: { primary_window: { used_percent: 6 } },
        }),
      )) as typeof fetch,
  }, new AbortController().signal);
  assertEquals(near.entries[0].state, "unavailable");
  assertEquals(calls, 0);
});

test("quota sources fail independently with bounded signals and secret-free output", async () => {
  const f = await fixture(10_000_000);
  const requests: string[] = [];
  const snapshot = await collectProviderUsage({
    ...f,
    home: f.root,
    now: () => 1000,
    nativeLimits(signal) {
      assert(signal instanceof AbortSignal);
      return Promise.resolve({ budgets: [], go: { rolling: { percent: 42 } } });
    },
    fetch: ((url, init) => {
      assert(init?.signal instanceof AbortSignal);
      assertEquals(init?.redirect, "error");
      assertEquals(init?.method, "GET");
      const headers = new Headers(init?.headers);
      requests.push(String(url));
      if (String(url).includes("anthropic.com")) {
        assertEquals(headers.get("anthropic-beta"), "oauth-2025-04-20");
        return Promise.resolve(
          new Response("Authorization: claude-secret /private/path", {
            status: 503,
          }),
        );
      }
      assertEquals(headers.get("Authorization"), "Bearer codex-secret");
      assertEquals(headers.get("chatgpt-account-id"), "account-fixture");
      return Promise.resolve(
        Response.json({ rate_limit: { primary_window: { used_percent: 25 } } }),
      );
    }) as typeof fetch,
  }, new AbortController().signal);
  assertEquals(snapshot.entries.map((row) => row.state), [
    "ready",
    "unavailable",
    "ready",
  ]);
  assertEquals(requests.length, 2);
  assert(
    !/secret|Authorization|private\/path|account-fixture/.test(
      JSON.stringify(snapshot),
    ),
  );
  assertEquals(
    (await readNativeCredentialIdentities(
      f.native,
      new AbortController().signal,
    ))?.get("console"),
    { email: "console@example.test", org: "Org" },
  );
  assertEquals(
    await readProviderHomeFile(
      undefined,
      f.files,
      ".claude.json",
      new AbortController().signal,
    ),
    undefined,
  );
  await Deno.symlink(`${f.root}/.claude.json`, `${f.root}/symlink`);
  const links = {
    ...f.files,
    local: () => Promise.resolve({ path: `${f.root}/symlink` }),
  };
  assertEquals(
    await readProviderHomeFile(
      f.root,
      links,
      ".claude.json",
      new AbortController().signal,
    ),
    undefined,
  );
  const controller = new AbortController();
  controller.abort();
  await assertRejects(() =>
    collectProviderUsage(
      { ...f, nativeLimits: () => Promise.resolve({}) },
      controller.signal,
    )
  );
});
