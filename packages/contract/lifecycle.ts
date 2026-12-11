// SPDX-License-Identifier: LGPL-3.0-only
import type { Call } from "./call.ts";
import type { EnvironmentView } from "./environment.ts";
import type { Settings } from "./registration.ts";
import type { CheckState, StopIntent } from "./values.ts";

/** Draft 9 A3: lifecycle of one adapter instance.
 * @implementedBy adapter
 */
export interface Instance {
  start(
    input: { environment: EnvironmentView; settings: Settings },
    call: Call,
  ): Promise<Record<string, never>>;
  /** Absent or unrecognized intent is `detach`. Never stop shared services. */
  stop(
    input: { intent?: StopIntent },
    call: Call,
  ): Promise<{ serviceRestarted?: boolean }>;
  /** Stop with data kept. An unavailable place may have no view. */
  retire(
    input: { environment?: EnvironmentView },
    call: Call,
  ): Promise<Record<string, never>>;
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
