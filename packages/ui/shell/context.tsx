// SPDX-License-Identifier: LGPL-3.0-only
import { createContext, type Element, useContext } from "solid-js";
import type {
  ApprovalModel,
  Disclosures,
  InboxModel,
  ListInteraction,
  MergedEntry,
  ProjectSelection,
  Selection,
  SessionRename,
  SessionUsageOwner,
  SidecarConnection,
  SidecarState,
} from "@otk/client";
import type { Toggles } from "../components/Toggles.ts";
import type { IndexEntry, Message } from "@otk/protocol";
import type { ThemeEngine } from "../theme/engine.ts";
import { ReloadProvider } from "../state/reload.tsx";
import { ClockDayContext } from "../components/Clock.tsx";
import { DisclosuresProvider } from "../components/Disclosure.tsx";
import { TranscriptActions } from "../features/transcript-context.tsx";
import type { ShellWork } from "../state/shell.ts";
import {
  type FilePathPorts,
  FilePathServices,
} from "../components/PathLink.tsx";
export type { ProjectSelection } from "@otk/client";
/** Live shell resources passed to features, never a component's internal state. */
export interface ShellPorts {
  taskNavigation(): import("@otk/client").TaskNavigationView;
  taskMembers: import("@otk/client").ClientTabs["taskMembers"];
  revealMessage(
    target: import("@otk/client").Selection,
    messageID: string,
  ): Promise<void>;
  observeIndex: import("@otk/client").ServerResources["observeIndex"];
  now(): number;
  today(): number;
  theme: ThemeEngine;
  toggles: Toggles;
  usage: SessionUsageOwner;
  rename?: SessionRename;
  projectRename?: import("@otk/client").ProjectRename;
  transcript: {
    messages(): Message[];
    records?():
      | Pick<
        import("@otk/client").TranscriptOwner,
        | "state"
        | "interaction"
        | "nativeSource"
        | "projection"
        | "prepareSource"
        | "residentSource"
      >
      | undefined;
    exhausted(): boolean;
    paging(): boolean;
    /** True only once this selection has a transcript baseline. */
    answered?(): boolean;
    older(): Promise<void>;
    reveal(messageID: string): Promise<void>;
  };
  servers(): SidecarState[];
  anyDeclared?: import("@otk/client").ServerResources["anyDeclared"];
  forms?: import("@otk/client").ServerResources["forms"];
  formReady?: import("@otk/client").ServerResources["formReady"];
  containerTerminal?:
    import("@otk/client").ServerResources["containerTerminal"];
  filePaths?: FilePathPorts;
  connection(id: string): SidecarConnection;
  inbox(id: string): InboxModel;
  visibleCommands?: import("@otk/client").ServerResources["visibleCommands"];
  knowledgeSearch: import("@otk/client").ServerResources["knowledgeSearch"];
  approvals(id: string): ApprovalModel;
  activePermissions?(
    target: Selection,
  ): import("@otk/protocol").PermissionRequest[];
  reportFailure?(cause: unknown): void;
  openProject(project: ProjectSelection): void;
  openProjectDraft?(project: ProjectSelection): void;
  mutateProgram?: import("@otk/client").ServerResources["mutateProgram"];
  addToPrompt(text: string): Promise<void> | void;
  draftImages?: import("@otk/client").DraftImages;
  showDraft?(): Promise<void>;
  project(): ProjectSelection | undefined;
  entries(): MergedEntry[];
  entry(server: string, session: string): IndexEntry | undefined;
  projectEntries(project: ProjectSelection): MergedEntry[];
  projectLabel: import("@otk/client").ServerResources["projectLabel"];
  projectMetadata: import("@otk/client").ServerResources["projectMetadata"];
  canOpenProjectSettings:
    import("@otk/client").ServerResources["canOpenProjectSettings"];
  openProjectSettings(
    target: ProjectSelection & { nativeProjectID?: string },
    ready?: () => void,
  ): Promise<void>;
  executionOwner?: import("@otk/client").ServerResources["executionOwner"];
  openContainerDrain?(
    sidecarId: string,
    owner:
      | import("@otk/client").ExecutionIndicator
      | import("@otk/protocol").ExecutionProfile,
  ): void;
  metadataEntry: import("@otk/client").ServerResources["metadataEntry"];
  sessionCollection: import("@otk/client").ServerResources["sessionCollection"];
  holdTaskOrder?: import("@otk/client").ServerResources["holdTaskOrder"];
  visibleRows: import("@otk/client").ServerResources["visibleRows"];
  projectProgress: import("@otk/client").ServerResources["projectProgress"];
  listInteraction(project: ProjectSelection, task?: string): ListInteraction;
  disclosures: Disclosures;
  work: ShellWork;
  selection(): Selection | undefined;
}
const Context = createContext<ShellPorts>();
export function ShellProvider(
  props: {
    ports: ShellPorts;
    children: Element;
    reload?: import("@otk/client").Reload;
  },
): Element {
  return (
    <ReloadProvider owner={props.reload}>
      <FilePathServices value={props.ports.filePaths ?? null}>
        <Context value={props.ports}>
          <DisclosuresProvider owner={props.ports.disclosures}>
            <ClockDayContext value={props.ports.today}>
              <TranscriptActions>{props.children}</TranscriptActions>
            </ClockDayContext>
          </DisclosuresProvider>
        </Context>
      </FilePathServices>
    </ReloadProvider>
  );
}
export function useShellPorts(): ShellPorts {
  return useContext(Context);
}
