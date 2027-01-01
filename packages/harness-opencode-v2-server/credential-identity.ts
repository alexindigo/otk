// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson, tryParseJson } from "@otk/json";
import type { ProviderAccountIdentity } from "@otk/contract";
import {
  type NativeTranscriptSource,
  withNativeTranscriptDb,
} from "./native-transcript-position.ts";

function claimObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null &&
      Object.getPrototypeOf(value) === Object.prototype
    ? value as Record<string, unknown>
    : undefined;
}

function displayClaim(value: unknown): string | undefined {
  // deno-lint-ignore no-control-regex -- Native display claims cannot contain controls.
  if (typeof value !== "string" || /[\x00-\x1f\x7f]/.test(value)) return;
  return value.trim().slice(0, 256) || undefined;
}

/** Adapter-owned contract projection, independent of the browser wire package. */
export function normalizeProviderAccount(
  raw: unknown,
): ProviderAccountIdentity | undefined {
  const fields = claimObject(raw);
  if (!fields) return;
  const email = displayClaim(fields.email);
  const plan = displayClaim(fields.plan);
  const org = displayClaim(fields.org);
  return email || plan || org
    ? {
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
      ...(org ? { org } : {}),
    }
    : undefined;
}

/** Explicit display allowlist; never spread native metadata into a public fact. */
export function metadataAccountIdentity(
  raw: unknown,
  access?: unknown,
): ProviderAccountIdentity | undefined {
  const metadata = claimObject(raw);
  const claims = jwtAccountIdentity(access);
  return normalizeProviderAccount({
    email: displayClaim(metadata?.email) ?? claims?.email,
    plan: displayClaim(metadata?.plan) ?? claims?.plan,
    org: displayClaim(metadata?.orgName) ?? displayClaim(metadata?.org),
  });
}

export function parseClaudeAccountJson(
  raw: string,
): ProviderAccountIdentity | undefined {
  try {
    const account = claimObject(claimObject(parseJson(raw))?.oauthAccount);
    return account && normalizeProviderAccount({
      email: displayClaim(account.emailAddress),
      plan: displayClaim(account.planDisplayName) ??
        displayClaim(account.billingType) ??
        displayClaim(account.rateLimitTier),
      org: displayClaim(account.organizationName),
    });
  } catch {
    return undefined;
  }
}

/** CLI evidence wins, while file metadata fills missing display fields. */
export function mergeProviderAccountIdentity(
  primary: ProviderAccountIdentity | undefined,
  fallback: ProviderAccountIdentity,
): ProviderAccountIdentity | undefined {
  return normalizeProviderAccount({
    email: primary?.email ?? fallback.email,
    plan: primary?.plan ?? fallback.plan,
    org: primary?.org ?? fallback.org,
  });
}

/** Read allowlisted display claims from stored JWTs. They are not proof of auth. */
export function jwtAccountIdentity(
  token: unknown,
): ProviderAccountIdentity | undefined {
  if (typeof token !== "string") return;
  const parts = token.split(".");
  const payload = parts[1];
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(payload)) return;

  let claims: Record<string, unknown> | undefined;
  try {
    const encoded = payload.replaceAll("-", "+").replaceAll("_", "/");
    const bytes = Uint8Array.from(
      atob(encoded),
      (character) => character.charCodeAt(0),
    );
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    claims = claimObject(parseJson(json));
  } catch {
    return;
  }
  if (!claims) return;

  const profile = claimObject(claims["https://api.openai.com/profile"]);
  const auth = claimObject(claims["https://api.openai.com/auth"]);
  const username = claims.preferred_username;
  const email = displayClaim(claims.email) ?? displayClaim(profile?.email) ??
    (typeof username === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)
      ? displayClaim(username)
      : undefined);
  const plan = displayClaim(auth?.chatgpt_plan_type);
  return email || plan
    ? { ...(email ? { email } : {}), ...(plan ? { plan } : {}) }
    : undefined;
}

export function readNativeCredentialIdentities(
  source: NativeTranscriptSource,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, ProviderAccountIdentity> | undefined> {
  return withNativeTranscriptDb(
    source,
    signal,
    function identities(sql) {
      try {
        const rows = sql.prepare(
          "SELECT id, json_extract(value, '$.access') AS access, json_extract(value, '$.metadata') AS metadata FROM credential WHERE json_extract(value, '$.type') = 'oauth'",
        ).all();
        const accounts = new Map<string, ProviderAccountIdentity>();
        for (const row of rows) {
          const metadata = typeof row.metadata === "string"
            ? tryParseJson(row.metadata)
            : undefined;
          const account = metadataAccountIdentity(metadata, row.access);
          if (typeof row.id === "string" && account) {
            accounts.set(
              row.id,
              account,
            );
          }
        }
        return accounts;
      } catch {
        // The DB may be unavailable or on an older schema. Do not expose its errors.
        return undefined;
      }
    },
    () => undefined,
    "foreground",
  );
}
