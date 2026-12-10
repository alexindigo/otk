// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CheckoutWrite,
  DirectoryVerdict,
  PluginCatalogWriteCommands,
  RequestWriteCommands,
  SessionDirectoryKey,
  SessionOwners,
  StartupHistoryCommand,
  writeStartupHistory,
} from "@otk/store";
import type { ExecutionConflict } from "@otk/protocol";
import type { ProjectOrderAdmission } from "../features/project-order-admission.ts";
import type { PreferenceCompletionCommands } from "./preference-commands.ts";
import type { LayoutCompletionCommands } from "./layout-commands.ts";
import type { InboxCompletionCommands } from "./inbox-commands.ts";
import type { InboxObserverCommands } from "./inbox-observer-commands.ts";
import type { HeldTranscriptCommands } from "./held-transcript-commands.ts";
import type { ApprovalWriteCommands } from "../features/approval-writes.ts";
import type {
  ProjectMetadataCommands,
  ProjectMoveCompletion,
  ProjectTemplateCompletion,
  ProjectVisitCompletion,
} from "./project-metadata-commands.ts";
import type { SavedBranchWriteCommands } from "./saved-branch-commands.ts";
import type {
  ProgramChanges,
  ProgramCompletionCommands,
  ProgramMaintenanceCommands,
} from "./program-commands.ts";
import type {
  SigningCompletionCommands,
  SigningTransportCommands,
} from "./signing-commands.ts";
import type { PromptWriteCommands } from "../features/prompt-ledger/writes.ts";
import type {
  SessionReferenceGeneration,
  SessionReferenceWriteCommands,
} from "../features/session-reference-commands.ts";

import type {
  CreatedSessionCompletionCommands,
  ProjectAddSaveCommand,
} from "../features/created-session-commands.ts";

export type ApplicationWriterConfig = {
  layoutEpoch: string;
  mode: "application" | "startup-program-policy";
  referenceAuthority?: SessionReferenceGeneration;
};

type SigningSelectionFact = {
  holderID: string;
  fingerprint: string;
  allowed?: readonly { holderID: string; fingerprint: string }[];
};

export type ProjectOrderChanges = {
  programChanges: ProgramChanges;
  execution: Pick<
    ExecutionConflict,
    "retired" | "survivor" | "kept" | "discarded" | "pathsConflict"
  >[];
  signing: {
    retired: string;
    survivor: string;
    kept: SigningSelectionFact | "inherit";
    discarded: SigningSelectionFact;
  }[];
};

/** Cloneable commands at the durable owner boundary. */
export type ApplicationWrite =
  & RequestWriteCommands
  & SessionReferenceWriteCommands
  & LayoutCompletionCommands
  & PluginCatalogWriteCommands
  & PreferenceCompletionCommands
  & InboxCompletionCommands
  & InboxObserverCommands
  & CreatedSessionCompletionCommands
  & ProjectAddSaveCommand
  & HeldTranscriptCommands
  & ApprovalWriteCommands
  & ProjectMetadataCommands
  & ProjectTemplateCompletion
  & ProjectVisitCompletion
  & ProjectMoveCompletion
  & SavedBranchWriteCommands
  & ProgramCompletionCommands
  & ProgramMaintenanceCommands
  & SigningCompletionCommands
  & SigningTransportCommands
  & PromptWriteCommands
  & {
    "providerSignIns.record": {
      input: { instance: string; provider: string; method: string };
      result: undefined;
    };
    checkoutSeed: { input: CheckoutWrite; result: undefined };
    "seen.upgradeOpened": { input: { user: string }; result: undefined };
    "signing.installation": { input: undefined; result: string };
    "sessionDirectory.missing": {
      input: SessionDirectoryKey;
      result: DirectoryVerdict;
    };
    "sessionDirectory.found": {
      input: SessionDirectoryKey;
      result: DirectoryVerdict;
    };
    "sessionOwners.claim": {
      input: { instance: string; ids: readonly string[]; firstSeen: number };
      result: {
        claimed: string[];
        conflict?: Exclude<ReturnType<SessionOwners["claim"]>, undefined>;
      };
    };
    "sessionOwners.recordPlacement": {
      input: {
        sessionID: string;
        instance: string;
        placement: Parameters<SessionOwners["recordPlacement"]>[2];
      };
      result: ReturnType<SessionOwners["placement"]>;
    };
    projectOrderAdmission: {
      input: ProjectOrderAdmission;
      result: ProjectOrderChanges;
    };
    startupHistory: {
      input: StartupHistoryCommand;
      result: ReturnType<typeof writeStartupHistory>;
    };
  };
