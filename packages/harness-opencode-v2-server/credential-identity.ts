// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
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
          "SELECT id, json_extract(value, '$.access') AS access FROM credential WHERE json_extract(value, '$.type') = 'oauth'",
        ).all();
        const accounts = new Map<string, ProviderAccountIdentity>();
        for (const row of rows) {
          const account = jwtAccountIdentity(row.access);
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
