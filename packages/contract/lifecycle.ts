// SPDX-License-Identifier: LGPL-3.0-only
import type { Call } from "./call.ts";
import type { EnvironmentView } from "./environment.ts";
import type { SessionID } from "./ids.ts";
import type { Settings } from "./registration.ts";
import type { CheckState, StopIntent } from "./values.ts";

/** Draft 9 A3. @implementedBy otk */
export interface StartInput {
  environment: EnvironmentView;
  settings: Settings;
  /** Existing session references the host needs the first native inventory to cover. */
  retainedSessions?: readonly SessionID[];
}

/** Draft 9 A3. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface StartResult {}

/** Draft 9 A3. @implementedBy otk */
export interface StopInput {
  intent?: StopIntent;
}

/** Draft 9 A3. @implementedBy adapter */
export interface StopResult {
  serviceRestarted?: boolean;
}

/** Draft 9 A3. @implementedBy otk */
export interface RetireInput {
  environment?: EnvironmentView;
}

/** Draft 9 A3. @implementedBy adapter */
// deno-lint-ignore no-empty-interface -- additional result fields are optional.
export interface RetireResult {}

/** Draft 9 A3: lifecycle of one adapter instance.
 * @implementedBy adapter
 */
export interface Instance {
  start(input: StartInput, call: Call): Promise<StartResult>;
  /** Absent or unrecognized intent is `detach`. Never stop shared services. */
  stop(input: StopInput, call: Call): Promise<StopResult>;
  /** Stop with data kept. An unavailable place may have no view. */
  retire(input: RetireInput, call: Call): Promise<RetireResult>;
}

/** Draft 9 A2-A3: pre-start dependency check.
 * @implementedBy adapter
 */
export interface CheckResult {
  state: CheckState;
  text?: string;
}

/** Draft 9 A3: reported guarantees; absence is unknown.
 * @implementedBy adapter
 */
export interface LifecycleFacts {
  survivesRestart?: boolean;
}
