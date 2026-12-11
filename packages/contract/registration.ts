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

/** Draft 9 A2: the one registration exported by an adapter.
 * @implementedBy adapter
 */
export interface Registration {
  core: number;
  kind: string;
  displayName: string;
  sessionCodes: SessionCodes;
  /** When absent, no adapter-specific fields or validation. */
  settings?: {
    fields?: readonly SettingsField[];
    validate(input: { settings: Settings }): Record<string, never>;
  };
  /** When absent, no declared needs. */
  needs?(input: { settings: Settings }): Needs;
  /** When absent, treat the pre-start check as `present`. */
  check?(
    input: { environment: EnvironmentView; settings: Settings },
    call: Call,
  ): Promise<CheckResult>;
  /** When absent, index through the ordinary reads (A10). */
  reader?: string;
  /** Construct one instance without I/O. */
  create(context: Context): Instance;
}
