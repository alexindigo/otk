// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ProviderAccountInput,
  ProviderAttemptResult,
  ProviderMethodFact,
  ProviderStartInput,
} from "@otk/contract";
import type { ActionOperation } from "./native-operation.ts";
import type { V2Catalogs } from "./catalogs.ts";

type Location = { directory?: string };
type Answer = Pick<ProviderStartInput, "answer">;
type StartTarget = Location & Pick<ProviderStartInput, "integrationID">;
export type ProviderStart =
  & StartTarget
  & (
    | (Answer & { kind: "key"; key: string })
    | (Answer & { kind: "oauth"; methodID: string })
    | (Answer & { kind: "external"; methodID: string; signIn?: true })
    | { kind: "command"; methodID: string }
  );

export type ProviderAccount =
  & Location
  & Pick<ProviderAccountInput, "integrationID" | "connectionID">
  & ({ kind: "rename"; label: string } | { kind: "activate" | "remove" });

export type ProviderMethod =
  & Omit<ProviderMethodFact, "kind" | "id">
  & (
    | { kind: "key" }
    | { kind: "oauth" | "external" | "command"; id: string }
  );

type Attempt = NonNullable<ProviderAttemptResult["info"]>;
export type ProviderAttemptInfo =
  & Pick<Attempt, "expires">
  & (
    | { kind: "command" }
    | (
      & { kind: "oauth"; mode: "auto" | "code" }
      & Required<Pick<Attempt, "url" | "instructions">>
      & Pick<Attempt, "deviceCode" | "paste">
    )
  );

export interface NativeAttempt {
  info: ProviderAttemptInfo;
  signal: AbortSignal;
  status(
    signal?: AbortSignal,
  ): Promise<"pending" | "complete" | "failed" | "expired">;
  complete(code: string, operation?: ActionOperation): Promise<void>;
  cancel(operation?: ActionOperation): Promise<void>;
}

export type ReadAgentModels = (
  location: Location,
  signal?: AbortSignal,
) => ReturnType<V2Catalogs["readAgentModels"]>;
