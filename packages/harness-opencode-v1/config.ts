// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import type {
  AttachmentPolicy,
  HelperSummary,
  IndexEntry,
  MessagePolicy,
} from "@otk/protocol";
import type { DigestPolicy } from "@otk/harness";
import type { Admission, Context, ReportPort } from "@otk/contract";

/** Native adapter inputs, independent of sidecar configuration/auth/state. */
export interface OpencodeV1Config {
  attachments: AttachmentPolicy;
  harness: {
    url: string;
    /** Operator-owned loopback origin; absent or empty disables model discovery. */
    modelcatalogurl?: string;
    username: string;
    password: string;
    db: string;
    heartbeattimeout: number;
    reconnectmax: number;
    /** Injected finite read I/O policy; effects have lifecycle cancellation only. */
    requestms: number;
  };
  index: { days: number };
}
export type OpencodeV1AdapterConfig = OpencodeV1Config & {
  messages: MessagePolicy;
  digest: DigestPolicy;
  catalogs: { concurrency: number; statconcurrency: number; pending: number };
  report: ReportPort;
  admission?: Admission;
  context?: Pick<Context, "storage">;
  digestReadback?: {
    helper(id: string): HelperSummary | undefined;
    observeHelper(notify: (id: string) => void): (() => void) | undefined;
    turns(id: string): IndexEntry["digest"]["turns"] | undefined;
    activityRecovery(): readonly string[];
  };
};
export function harnessDb(
  cfg: Pick<OpencodeV1Config, "harness">,
  env: Record<string, string> = Deno.env.toObject(),
): string {
  return cfg.harness.db ||
    join(
      env.XDG_DATA_HOME || join(env.HOME!, ".local/share"),
      "opencode/opencode.db",
    );
}
