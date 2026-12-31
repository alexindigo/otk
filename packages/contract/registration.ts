// SPDX-License-Identifier: LGPL-3.0-only
import type { Call } from "./call.ts";
import type { Context } from "./context.ts";
import type { EnvironmentView, Needs } from "./environment.ts";
import type { SessionCodes } from "./ids.ts";
import type { CheckResult, Instance } from "./lifecycle.ts";

/** Draft 9 A4: per-field resolved values in the place. */
export type Settings = Readonly<Record<string, unknown>>;

/** Draft 9 A2: no known kinds fixed here; readerFallback = plain text. */
export type SettingsFieldKind = string;

/** Draft 9 A2: field description for the generic settings form.
 * @implementedBy adapter
 */
export interface SettingsField {
  id: string;
  label: string;
  kind: SettingsFieldKind;
  default?: unknown;
  secret?: boolean;
  restart?: boolean;
}

/** Draft 9 A2. @implementedBy otk */
export interface ValidateSettingsInput {
  settings: Settings;
}

/** Draft 9 A2. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface ValidateSettingsResult {}

/** Draft 9 A2. @implementedBy otk */
export interface NeedsInput {
  settings: Settings;
}

/** Draft 9 A2. @implementedBy otk */
export interface CheckInput {
  environment: EnvironmentView;
  settings: Settings;
}

/** Draft 9 A2: the one registration exported by an adapter.
 * @implementedBy adapter
 */
export interface Registration {
  core: number;
  kind: string;
  displayName: string;
  description?: string;
  /** Emits positive completion.confirmed evidence for an exact live terminal. */
  readonly supportsSettlement?: boolean;
  sessionCodes: SessionCodes;
  /** When absent, no adapter-specific fields or validation. */
  settings?: {
    fields?: readonly SettingsField[];
    validate(input: ValidateSettingsInput): ValidateSettingsResult;
  };
  /** When absent, no declared needs. */
  needs?(input: NeedsInput): Needs;
  /** When absent, treat the pre-start check as `present`. */
  check?(
    input: CheckInput,
    call: Call,
  ): Promise<CheckResult>;
  /** When absent, index through the ordinary reads (A10). */
  reader?: string;
  /** Construct one instance without I/O. */
  create(context: Context): Instance;
}
