// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import { otkMark, otkMarkSrcset } from "./brand.ts";
import { projectRowPaint } from "./project-row-paint.ts";
import {
  collectionState,
  createInlineRename,
  createProjectOrderAnnouncement,
  type Disclosures,
  type DisclosureState,
  failureValue,
  type ProgramSectionEntry,
  type ProjectBranch,
  projectBranchPresentation,
  projectGroup,
  projectRepository as repository,
  projectRepositoryKey as repositoryKey,
  projectSections,
  projectTree,
  treePaths,
  visibleProgramNeighbor,
  visibleProgramSections,
} from "@otk/client";
import {
  archiveEntityID,
  entityKey,
  OTHER_PROGRAM_ID,
  type Program,
  UNKNOWN_REPOSITORY,
} from "@otk/protocol";
import {
  entityLabel,
  type EntityStateStore,
  lamp,
  lampRunning,
} from "@otk/client";
import ProgressStatus from "./ProgressStatus.tsx";
import PaneState from "./PaneState.tsx";
import "./ProjectInbox.css" with { type: "text" };
import SidebarRow, {
  SidebarFeedback,
  SidebarFrame,
  SidebarLampAction,
} from "./SidebarRow.tsx";
import { ControlIcon } from "./ControlValue.tsx";
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import {
  checkoutLabel,
  projectLabel,
  type ProjectProjectionRow,
  type ProjectRename,
  type ProjectRenameTarget,
  type ProjectSelection,
  type ServerResources,
  type SidecarState,
} from "@otk/client";
import {
  type Preferences,
  type ProjectMove,
  type ProjectMoveTarget,
  SHELL_WIDTHS,
  type ShellLayout,
} from "@otk/protocol";
import StatusLight from "./StatusLight.tsx";
import ProjectLamp from "./ProjectLamp.tsx";
import ConnectionBadge from "./ConnectionBadge.tsx";
import { createResize } from "./resize.ts";
import { createRowReorder, type RowDrop } from "./row-reorder.ts";
import { acquireViewport } from "./viewport.ts";
import { nativeAttributes } from "./native-attributes.ts";
import {
  KeyboardIcon,
  MoreIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
} from "./ChromeIcons.tsx";
import {
  commandHints,
  ownedAction,
  ownedCommand,
  selectionFocus,
  useCommandPorts,
  useOperationReporter,
} from "../keyboard/context.tsx";
import CommandMenu from "./CommandMenu.tsx";
import ActionButton from "./ActionButton.tsx";
import { contextMenuAtCenter } from "./ContextMenu.tsx";
import SidebarRail from "./SidebarRail.tsx";
import { contextTarget } from "./context-target.ts";
import { afterFocusLayout } from "../keyboard/focus.ts";
import { TreeNode } from "./Tree.tsx";
import { BoundDisclosure } from "./Disclosure.tsx";
import ChromeMeta, { MetaItem, SectionHeader } from "./ChromeMeta.tsx";
import SidebarTimer from "./SidebarTimer.tsx";
import TitleEditor, { TitleFeedback } from "./TitleEditor.tsx";
import SectionLabel, { OTHER_PROGRAM } from "./SectionLabel.tsx";
import ProgramPicker, {
  MOVE_TO_PROGRAM,
  NEW_PROGRAM,
} from "./ProgramPicker.tsx";
import type { ListPickerControl } from "./ListPicker.tsx";
import { solidState } from "../state/binding.ts";
export interface ProjectRow extends ProjectProjectionRow {
  sidecarId: string;
  label: string;
  otkProjectID?: string;
  program?: ReturnType<ServerResources["projects"]>[number]["program"];
  unsettled?: boolean;
}
export default function ProjectInbox<T extends ProjectRow>(props: {
  disclosure: Disclosures;
  projects: T[];
  programs?: ServerResources["programs"];
  mutateProgram?: ServerResources["mutateProgram"];
  confirmProgramDelete?(
    title: string,
    message: string,
    action: string,
  ): Promise<boolean>;
  duplicateName(name: string): boolean;
  projectLabel?(sidecarId: string, directory: string): string;
  projectRename?: ProjectRename;
  canRename?(row: ProjectRow): boolean;
  servers: SidecarState[];
  selected?: ProjectSelection;
  prefs: Preferences;
  layout?: ShellLayout;
  ready: boolean;
  projectsReady?: boolean;
  history?: import("solid-js").Element;
  regionID?: string;
  collapseToggle?: import("solid-js").Element;
  ref?(element: HTMLElement): void;
  onOpen(project: ProjectSelection): void;
  onAttention?(project: ProjectSelection): void;
  onInactive(project: ProjectSelection, value: boolean): void | Promise<void>;
  requestedInactive?(project: ProjectSelection): boolean | undefined;
  onMove?(id: string, move: ProjectMove): Promise<void>;
  onLayout(patch: Partial<ShellLayout>): Promise<void>;
  /** The connection's entity states; standalone consumers present rows'. */
  entities?(server: string): EntityStateStore;
}): import("solid-js").Element {
  const projectsState = () =>
    collectionState(props.projectsReady ?? props.ready, props.projects.length);
  const disclosure = props.disclosure;
  const inactiveDisclosure = disclosure.bind("inactive", {
    scope: "",
    id: "inactive",
  });
  const inactiveOpen = inactiveDisclosure.open;
  const report = useOperationReporter();
  const failLayout = (cause: unknown) =>
    report(cause, { actionLabel: "Saving project layout" });
  const ports = useCommandPorts(), { commands } = ports;
  const add = ownedCommand(ports, {
    id: "project.add",
    title: "Add project",
    description: "Add project - create or add a project directory.",
    category: "Projects",
    context: { kind: "projects", order: 0 },
    enabled: () =>
      commands.enabled("dialog.open", undefined, { id: "add-project" }),
    run: () => commands.run("dialog.open", { id: "add-project" }),
  });
  ownedCommand(ports, {
    id: "projects.inactive",
    title: "Show inactive projects",
    description:
      "Inactive projects - show or hide projects with no current activity.",
    category: "Projects",
    context: {
      kind: "projects",
      order: 30,
      title: () =>
        inactiveOpen() ? "Hide inactive projects" : "Show inactive projects",
    },
    enabled: () => projectLists().inactiveCount > 0,
    run: () => inactiveDisclosure.set(!inactiveOpen()),
  });
  const hints = commandHints(ports);
  const layout = () => props.layout ?? props.prefs.shellLayout;
  const collapsed = () => layout().leftCollapsed;
  const bounds = SHELL_WIDTHS.left;
  const resize = createResize({
    width: () => layout().leftWidth,
    ready: () => props.ready && !collapsed(),
    direction: 1,
    bounds,
    save: (leftWidth) => props.onLayout({ leftWidth }),
    fail: failLayout,
  });
  const width = resize.width;
  const open = ownedAction("project.open", props.onOpen, {
    description: "Project - open its selected or default session.",
    arguments: {
      type: "object",
      properties: {
        sidecarId: { type: "string" },
        directory: { type: "string" },
      },
    },
  });
  const openAttention = ownedAction(
    "project.attention",
    props.onAttention ?? props.onOpen,
    {
      arguments: {
        type: "object",
        properties: {
          sidecarId: { type: "string" },
          directory: { type: "string" },
        },
      },
    },
  );
  const renameTarget = (
    project: ProjectRow,
  ): ProjectRenameTarget | undefined => {
    const projectID = project.summary?.presentation?.id;
    if (!projectID) return;
    return {
      sidecarId: project.sidecarId,
      directory: project.directory,
      projectID,
      title: project.displayName ??
        checkoutLabel(project.directory, project.summary),
    };
  };
  const renameRow = (input: ProjectSelection) => {
    if (!props.ready || !props.projectRename) return;
    const row = props.projects.find((p) =>
      p.sidecarId === input.sidecarId && p.directory === input.directory
    );
    if (row && props.canRename?.(row)) return row;
  };
  const renameArgs = {
    type: "object" as const,
    properties: {
      sidecarId: { type: "string" as const },
      directory: { type: "string" as const },
    },
  };
  const captureReturn = () => ports.keyboard?.focusOwner.returnLease();
  let restoreRename: ReturnType<typeof captureReturn>;
  ownedAction("project.rename", (input: ProjectSelection) => {
    const row = renameRow(input), target = row && renameTarget(row);
    if (target) {
      restoreRename = captureReturn();
      props.projectRename?.start(target);
    }
  }, {
    arguments: renameArgs,
    description: "Project name - open the inline name editor.",
    context: { kind: "project", title: () => "Rename", order: -20 },
    enabled: (_ctx, input) =>
      !!input && !!props.projectRename?.canSubmit() &&
      !!renameRow(input),
  });
  const resetRow = (input: ProjectSelection) => {
    const row = renameRow(input);
    return row?.summary?.presentation?.name ? row : undefined;
  };
  ownedAction("project.resetName", async (input: ProjectSelection) => {
    const row = resetRow(input), target = row && renameTarget(row);
    if (target) await props.projectRename?.reset(target);
  }, {
    arguments: renameArgs,
    description: "Project name - restore the detected name.",
    context: { kind: "project", title: () => "Reset name", order: -10 },
    enabled: (_ctx, input) =>
      !!input && !!props.projectRename?.canSubmit() && !!resetRow(input),
  });
  ownedAction(
    "project.inactive",
    (input: { sidecarId: string; directory: string; value: boolean }) => {
      return props.onInactive(input, input.value)?.catch((cause) => {
        report(cause, {
          actionLabel: input.value ? "Mark inactive" : "Mark active",
          target: input,
        });
        throw cause;
      });
    },
    {
      arguments: {
        type: "object",
        properties: {
          sidecarId: { type: "string" },
          directory: { type: "string" },
          value: { type: "boolean" },
        },
      },
      context: {
        kind: "project",
        title: (input) => input.value ? "Mark inactive" : "Mark active",
      },
      enabled: (_ctx, input) =>
        props.ready && !!input &&
        props.projects.some((project) =>
          project.sidecarId === input.sidecarId &&
          project.directory === input.directory &&
          projectGroup(project) !== "discovered"
        ),
    },
  );
  const projectLists = createMemo(() => projectSections(props.projects));
  const liveRows = () => projectLists().active;
  type ProgramSection = ProgramSectionEntry<ProjectRow>;
  const programKey = (sidecarId: string, id: string) =>
    JSON.stringify([sidecarId, id]);
  type Section = "Active" | "Inactive" | "Discovered";
  const roots = (section: Section) =>
    section === "Active"
      ? liveRows()
      : section === "Inactive"
      ? projectLists().inactive
      : discoveredOpen()
      ? projectLists().discovered
      : projectLists().discoveredAttention;
  const headings = new Map<string, HTMLDivElement>();
  const focusButtons = new Map<string, HTMLButtonElement>();
  const rowLifetimes = new Map<string, symbol>();
  const programHeadings = new Map<string, HTMLDivElement>();
  const programButtons = new Map<string, HTMLButtonElement>();
  const rowErrors = new Map<string, (cause: unknown) => void>();
  const orderStatus = createProjectOrderAnnouncement(solidState);
  const connectedProgram = (sidecar: string) =>
    props.ready && props.mutateProgram && props.programs?.(sidecar).ready &&
    props.servers.some((s) => s.id === sidecar && s.status === "connected");
  const currentPrograms = (sidecar: string): readonly Program[] =>
    props.programs?.(sidecar).programs ?? [];
  const programCounts = createMemo(() => {
    const counts = new Map<string, number>();
    for (const row of props.projects) {
      if (!row.otkProjectID || row.level === "worktree" || row.archived) {
        continue;
      }
      const key = programKey(
        row.sidecarId,
        row.program?.id ?? OTHER_PROGRAM_ID,
      );
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  });
  const countProgram = (sidecar: string, id: string) =>
    programCounts().get(programKey(sidecar, id)) ?? 0;
  type ProgramTarget = { sidecarId: string; id: string };
  const getProgram = ({ sidecarId, id }: ProgramTarget) =>
    currentPrograms(sidecarId).find((p) => p.id === id);
  const programArgs = {
    type: "object" as const,
    properties: {
      sidecarId: { type: "string" as const },
      id: { type: "string" as const },
    },
  };
  const programEditor = createInlineRename<
    { sidecarId: string; id?: string; title: string }
  >({
    factory: solidState,
    same: (a, b) => a.sidecarId === b.sidecarId && a.id === b.id,
    rename: async (target, name) => {
      if (target.id) {
        await props.mutateProgram!(target.sidecarId, "programs.rename", {
          id: target.id,
          name,
        });
      } else {
        await props.mutateProgram!(
          target.sidecarId,
          "programs.create",
          {
            name,
          },
        );
      }
    },
    failure: (cause, target) =>
      failureValue(cause, {
        actionLabel: target.id ? "Renaming program" : "Creating program",
        target: { sidecarId: target.sidecarId, label: target.title },
      }),
    reportOperation: ports.reportOperation,
  });
  const programSections = createMemo(() => {
    const listed = props.servers.flatMap((server) =>
      (props.programs?.(server.id).programs ?? []).map((p) => ({
        key: programKey(server.id, p.id),
        sidecarId: server.id,
        id: p.id,
        name: p.name,
        nodes: [],
      } satisfies ProgramSection))
    );
    if (!listed.length) {
      return { all: [] as ProgramSection[], shown: [] as ProgramSection[] };
    }
    // Presentation partition of the published order/membership, never a sort.
    const other = props.servers.map((server): ProgramSection => ({
      key: programKey(server.id, OTHER_PROGRAM_ID),
      sidecarId: server.id,
      id: OTHER_PROGRAM_ID,
      name: OTHER_PROGRAM,
      nodes: [],
    }));
    const sections = new Map<string, ProgramSection>(
      [...listed, ...other].map((p) => [p.key, p]),
    );
    for (const node of liveRows()) {
      const { sidecarId, program } = node.project;
      sections.get(programKey(sidecarId, program?.id ?? OTHER_PROGRAM_ID))
        ?.nodes.push(node);
    }
    const all = [
      ...listed,
      ...other.filter((p) =>
        p.nodes.length || listed.some((item) => item.sidecarId === p.sidecarId)
      ),
    ];
    const editing = programEditor.state.editing;
    const renaming = editing?.id
      ? programKey(editing.sidecarId, editing.id)
      : undefined;
    const shown = visibleProgramSections(all, {
      created: (section) =>
        !!props.programs?.(section.sidecarId).createdProgram?.(section.id),
      renaming,
    });
    return { all, shown };
  });
  const allProgramSections = () => programSections().all;
  const shownProgramSections = () => programSections().shown;
  createEffect(
    () =>
      allProgramSections().filter((section) => section.nodes.length > 0).map((
        section,
      ) => [section.sidecarId, section.id] as const),
    (filled) => {
      for (const [sidecarId, id] of filled) {
        props.programs?.(sidecarId).retireCreatedProgram?.(id);
      }
    },
  );
  const creating = () =>
    !!programEditor.state.editing && !programEditor.state.editing.id;
  const newProgramServer = (sidecar?: string) =>
    sidecar ?? props.selected?.sidecarId ?? props.servers[0]?.id;
  const createProgramCommand = {
    id: "program.create",
    title: NEW_PROGRAM,
    category: "Programs",
    context: { kind: "projects", order: 1 },
    enabled: (ctx: import("@otk/client").CommandContext) => {
      const sidecar = newProgramServer(ctx.sidecar);
      return !!sidecar && !collapsed() && !!connectedProgram(sidecar) &&
        programEditor.state.pendingTitle === undefined;
    },
    run: (ctx: import("@otk/client").CommandContext) => {
      const sidecarId = newProgramServer(ctx.sidecar);
      if (sidecarId) {
        programEditor.start({ sidecarId, title: "" });
        programEditor.edit(NEW_PROGRAM);
      }
    },
  };
  ownedCommand(ports, createProgramCommand);
  const renameProgramTitle = "Rename program";
  ownedCommand<ProgramTarget>(ports, {
    id: "program.rename",
    category: "Programs",
    title: renameProgramTitle,
    arguments: programArgs,
    context: { kind: "program", order: 0, title: () => "Rename" },
    enabled: (_ctx, target) =>
      !!target && !!connectedProgram(target.sidecarId) &&
      !!getProgram(target) && programEditor.state.pendingTitle === undefined,
    run: (_ctx, target) => {
      const program = getProgram(target);
      if (program) programEditor.start({ ...target, title: program.name });
    },
  });
  const moveProgram = async (
    target: ProgramTarget,
    position: ProjectMoveTarget,
  ) => {
    const before = getProgram(target);
    if (!before || !props.mutateProgram) return;
    orderStatus.begin();
    await props.mutateProgram(target.sidecarId, "programs.move", {
      id: target.id,
      ...position,
    });
    const programs = currentPrograms(target.sidecarId);
    const index = programs.findIndex((program) => program.id === target.id);
    if (index >= 0) {
      orderStatus.position(programs[index].name, index, programs.length);
    }
  };
  type ProgramStep = ProgramTarget & { delta: -1 | 1 };
  const programNeighbor = (target: ProgramStep) => {
    if (!connectedProgram(target.sidecarId)) return;
    return visibleProgramNeighbor(
      shownProgramSections(),
      target,
      OTHER_PROGRAM_ID,
    );
  };
  const programMoveCommand = "program.move";
  ownedCommand<ProgramStep>(ports, {
    id: programMoveCommand,
    title: "Move program",
    category: "Programs",
    arguments: {
      ...programArgs,
      properties: {
        ...programArgs.properties,
        delta: { type: "number", enum: [-1, 1] },
      },
    },
    context: {
      kind: "program",
      order: 10,
      group: "position",
      showUnavailable: true,
      arguments: programArgs,
      items(target) {
        return ([-1, 1] as const).map((delta) => ({
          key: String(delta),
          title: delta < 0 ? "Move up" : "Move down",
          args: { ...target, delta },
        }));
      },
    },
    availability: (_ctx, target) =>
      target && programNeighbor(target)
        ? { available: true }
        : { available: false, reason: "No program in that direction" },
    run: async (_ctx, target) => {
      const next = programNeighbor(target);
      if (next) {
        await moveProgram(
          target,
          target.delta < 0 ? { before: next.id } : { after: next.id },
        );
      }
    },
  });
  const deleteTitle = "Delete program";
  ownedCommand<ProgramTarget>(ports, {
    id: "program.delete",
    title: `${deleteTitle}...`,
    category: "Programs",
    arguments: programArgs,
    context: { kind: "program", order: 20, group: "delete", destructive: true },
    enabled: (_ctx, target) =>
      !!target && !!props.confirmProgramDelete &&
      !!connectedProgram(target.sidecarId) && !!getProgram(target),
    run: async (_ctx, target) => {
      const program = getProgram(target);
      if (!program || !props.confirmProgramDelete) return;
      const count = countProgram(target.sidecarId, target.id);
      const projects = count === 1 ? "1 project" : `${count} projects`;
      const goes = count === 1 ? "moves" : "move";
      const destination = props.programs?.(target.sidecarId).auto
        ? `their GitHub owner groups, or ${OTHER_PROGRAM} if they have none`
        : OTHER_PROGRAM;
      const note = program.origin === "auto"
        ? " This automatic program will not come back."
        : "";
      if (
        await props.confirmProgramDelete(
          `${deleteTitle} "${program.name}"?`,
          `Its ${projects} ${goes} to ${destination}. Projects, tasks and sessions are not changed.${note}`,
          deleteTitle,
        )
      ) {
        await props.mutateProgram?.(target.sidecarId, "programs.delete", {
          id: target.id,
        });
      }
    },
  });
  type Assignable = ProjectRow & { otkProjectID: string };
  const assignable = (row: ProjectRow): row is Assignable =>
    !!row.otkProjectID && row.level !== "worktree" && !row.archived;
  const pickerProject = (input: ProjectSelection) =>
    props.projects.find((row): row is T & Assignable =>
      row.sidecarId === input.sidecarId && row.directory === input.directory &&
      assignable(row)
    );
  // A transient menu holds its invoking identity, not a copy of the project.
  const [pickerKey, setPickerKey] = createSignal<string>();
  const pickerRow = () =>
    props.projects.find((row): row is T & Assignable =>
      assignable(row) &&
      JSON.stringify([row.sidecarId, row.directory]) === pickerKey()
    );
  let picker: ListPickerControl | undefined;
  const pickerLabel = "Move to program";
  const assign = (
    row: Assignable,
    id: string | null,
    position?: ProjectMoveTarget,
  ) => {
    if (!props.mutateProgram) return Promise.resolve();
    orderStatus.begin();
    return props.mutateProgram(row.sidecarId, "programs.assign", {
      project: row.otkProjectID,
      program: id,
      ...position,
    }).then(({ projection }) => {
      const programs = projection?.programs;
      if (!programs) return;
      const effective = programs.members[row.otkProjectID]?.program;
      const label = effective
        ? programs.programs.find((program) => program.id === effective)?.name
        : OTHER_PROGRAM;
      if (label) {
        orderStatus.assigned(
          row.displayName ?? checkoutLabel(row.directory, row.summary),
          label,
        );
      }
    });
  };
  ownedCommand<ProjectSelection>(ports, {
    id: "project.moveToProgram",
    title: MOVE_TO_PROGRAM,
    category: "Programs",
    arguments: renameArgs,
    context: { kind: "project", order: -4, group: "position" },
    enabled: (_ctx, input) =>
      !!input && !collapsed() && !!connectedProgram(input.sidecarId) &&
      !!pickerProject(input),
    run: (_ctx, input) => {
      const row = pickerProject(input);
      const key = selectionKey(input);
      const origin = key && focusButtons.get(key);
      if (!key || !row || !origin) return;
      setPickerKey(key);
      picker?.open(
        { bottomRight: headings.get(key) ?? origin, origin, returnTo: origin },
        ports.keyboard?.focusOwner.modality() === "pointer"
          ? "pointer"
          : "keyboard",
      );
    },
  });
  let scroller: HTMLElement | undefined;
  let scrollLease: ReturnType<typeof acquireViewport> | undefined;
  onCleanup(() => scrollLease?.release());
  const sections = (): Section[] => ["Active", "Discovered", "Inactive"];
  type GroupScope = `program:${string}`;
  type ReorderScope = Section | GroupScope | "Programs";
  const scopeFor = (group: ProgramSection): GroupScope =>
    `program:${group.key}`;
  const grouped = (scope: ReorderScope): scope is GroupScope =>
    scope.startsWith("program:");
  const groupIn = (scope: ReorderScope) =>
    grouped(scope)
      ? allProgramSections().find((group) => scopeFor(group) === scope)
      : undefined;
  const nodesIn = (scope: Exclude<ReorderScope, "Programs">) =>
    grouped(scope) ? groupIn(scope)?.nodes ?? [] : roots(scope);
  const reorderable = (node: ProjectBranch<ProjectRow>) =>
    assignable(node.project);
  const sectionOf = (key: string) =>
    (shownProgramSections().length
      ? [
        ...shownProgramSections().map(scopeFor),
        ...sections().filter((s) => s !== "Active"),
      ]
      : sections()).find((section) =>
        nodesIn(section).some((node) => node.key === key && reorderable(node))
      );
  const focusable = (key: string) => focusButtons.get(key);
  const focusedRoot = () =>
    [...headings.keys()].find((key) =>
      focusable(key) === document.activeElement
    );
  const selectionKey = (input: { directory?: string; sidecarId?: string }) =>
    input.directory && input.sidecarId
      ? JSON.stringify([input.sidecarId, input.directory])
      : focusedRoot();
  const peers = (section: Exclude<ReorderScope, "Programs">, sidecar: string) =>
    nodesIn(section).filter((node) =>
      node.project.sidecarId === sidecar && reorderable(node)
    );
  async function commitMove(
    key: string,
    target: ProjectMoveTarget,
    pointer = false,
  ) {
    const section = sectionOf(key);
    const row = section &&
      nodesIn(section).find((node) => node.key === key)?.project;
    if (!section || !row?.otkProjectID || !props.onMove) return;
    const anchor = "before" in target ? target.before : target.after;
    if (
      !peers(section, row.sidecarId).some((node) =>
        node.project.otkProjectID === anchor
      )
    ) return;
    const origin = focusable(key);
    const name = groupIn(section)?.name ?? section;
    const restore = document.activeElement === origin
      ? ports.keyboard?.focusOwner.returnLease(
        !pointer && origin?.matches(":focus-visible"),
      )
      : undefined;
    orderStatus.begin();
    await props.onMove(row.sidecarId, { id: row.otkProjectID, ...target });
    afterFocusLayout(() => {
      restore?.(focusable(key), origin);
      const nodes = peers(section, row.sidecarId);
      const index = nodes.findIndex((node) => node.key === key);
      orderStatus.position(
        row.displayName ?? checkoutLabel(row.directory, row.summary),
        index,
        nodes.length,
        name,
      );
    });
  }
  type Step = { sidecarId?: string; directory?: string; delta: -1 | 1 };
  const focusedProgram = () =>
    shownProgramSections().find((p) =>
      p.id !== OTHER_PROGRAM_ID &&
      programButtons.get(p.key) === document.activeElement
    );
  const programStep = (input: Step): ProgramStep | undefined => {
    if (input.directory || input.sidecarId) return;
    const program = focusedProgram();
    return program &&
      { sidecarId: program.sidecarId, id: program.id, delta: input.delta };
  };
  const neighbor = (input: Step) => {
    const key = selectionKey(input), section = key && sectionOf(key);
    const anchor = section && nodesIn(section).find((node) => node.key === key);
    if (!key || !section || !anchor || !props.ready || !props.onMove) return;
    const candidates = peers(section, anchor.project.sidecarId);
    const next = candidates[
      candidates.findIndex((node) => node.key === key) + input.delta
    ];
    if (next?.project.otkProjectID) {
      return { key, id: next.project.otkProjectID };
    }
  };
  const moveCommand = `project.move@${createUniqueId()}`;
  ownedCommand<Step, void>(ports, {
    id: moveCommand,
    name: "project.move",
    scope: "control",
    title: "Move project",
    category: "Controls",
    arguments: {
      type: "object",
      properties: {
        sidecarId: { type: "string", optional: true },
        directory: { type: "string", optional: true },
        delta: { type: "number", enum: [-1, 1] },
      },
    },
    context: {
      kind: "project",
      order: -5,
      group: "position",
      showUnavailable: true,
      arguments: renameArgs,
      items(input) {
        const key = selectionKey(input);
        if (!props.onMove || !key || !sectionOf(key)) return [];
        return ([-1, 1] as const).map((delta) => ({
          key: String(delta),
          title: delta < 0 ? "Move up" : "Move down",
          args: { ...input, delta },
        }));
      },
    },
    availability: (_ctx, input) => {
      const step = input && programStep(input);
      return step && programNeighbor(step) || input && neighbor(input)
        ? { available: true }
        : { available: false, reason: "No item in that direction" };
    },
    run: async (_ctx, input) => {
      const step = programStep(input);
      if (step) {
        await commands.run(programMoveCommand, step);
        return;
      }
      const next = neighbor(input);
      if (next) {
        await commitMove(
          next.key,
          input.delta < 0 ? { before: next.id } : { after: next.id },
        );
      }
    },
  });
  onSettled(() => {
    const keys = ports.keyboard?.keymap;
    if (!keys) return;
    const when = () => !!focusedRoot() || !!focusedProgram();
    const up = keys.bind({
      id: "project.moveUp",
      command: moveCommand,
      args: { delta: -1 },
      key: "Alt+ArrowUp",
      ctx: "sidebar",
    }, when);
    const down = keys.bind({
      id: "project.moveDown",
      command: moveCommand,
      args: { delta: 1 },
      key: "Alt+ArrowDown",
      ctx: "sidebar",
    }, when);
    return () => {
      up();
      down();
    };
  });
  const programReorderable = () =>
    shownProgramSections().filter((p) => p.id !== OTHER_PROGRAM_ID);
  async function commitDrop(key: string, drop: RowDrop<ReorderScope>) {
    if (drop.section === "Programs") {
      const source = programReorderable().find((p) => p.key === key);
      if (source && drop.target) await moveProgram(source, drop.target);
      return;
    }
    const from = sectionOf(key);
    if (!from) return;
    const group = groupIn(drop.section);
    if (group && (drop.onto || drop.section !== from)) {
      const source = nodesIn(from).find((node) => node.key === key)?.project;
      if (
        !source || !assignable(source) || source.sidecarId !== group.sidecarId
      ) return;
      const last = peers(drop.section, source.sidecarId).findLast((node) =>
        node.key !== key
      )?.project.otkProjectID;
      await assign(
        source,
        group.id === OTHER_PROGRAM_ID ? null : group.id,
        drop.onto && last ? { after: last } : drop.target,
      );
    } else if (drop.target) await commitMove(key, drop.target, true);
  }
  const reorder = createRowReorder<ReorderScope>({
    items(section) {
      if (section === "Programs") {
        return programReorderable().map((p) => ({
          key: p.key,
          id: p.id,
          sidecar: p.sidecarId,
          element: () => programHeadings.get(p.key),
        }));
      }
      return nodesIn(section).map((node) => ({
        key: node.key,
        id: node.project.otkProjectID ?? "",
        sidecar: node.project.sidecarId,
        element: () => headings.get(node.key),
      }));
    },
    label(hit, from, sidecar) {
      if (!grouped(from) || !connectedProgram(sidecar)) return;
      const over = hit.closest<HTMLElement>("[data-program-key]")?.dataset
        .programKey;
      const group = shownProgramSections().find((p) =>
        p.key === over && p.sidecarId === sidecar
      );
      if (group) return { section: scopeFor(group), onto: group.key };
    },
    destination(hit, from, sidecar) {
      if (from === "Programs") {
        const over = hit.closest<HTMLElement>("[data-program-key]")?.dataset
          .programKey;
        return programReorderable().some((p) =>
            p.key === over && p.sidecarId === sidecar
          )
          ? from
          : undefined;
      }
      const over = hit.closest<HTMLElement>("[data-reorder-section]")?.dataset
        .reorderSection as ReorderScope | undefined;
      if (over === from) return from;
      if (!over || !grouped(from) || !connectedProgram(sidecar)) return;
      if (groupIn(over)?.sidecarId === sidecar) return over;
    },
    scroller: () => scroller,
    scrollBy: (delta) => scrollLease?.owner.input({ delta }),
    move: commitDrop,
    menu: (key) => {
      const origin = focusable(key) ?? programButtons.get(key);
      if (origin) contextMenuAtCenter(origin);
    },
    failure: (key, cause) => {
      const present = rowErrors.get(key);
      if (present) present(cause);
      else report(cause, { actionLabel: "Moving a program or project" });
    },
  });
  const archivedRows = (repo: ProjectRow) =>
    projectLists().archives.get(repositoryKey(repo)) ?? [];
  type BranchRow =
    & {
      key: string;
      depth: number;
      intent: DisclosureState;
    }
    & (
      | { kind: "archive"; repo: ProjectRow }
      | {
        kind: "project";
        node: ProjectBranch<ProjectRow>;
        hasChildren: boolean;
        archived: boolean;
      }
    );
  function groupRows(
    root?: ProjectBranch<ProjectRow>,
    repo?: ProjectRow,
    base: readonly boolean[] = [],
  ) {
    const rows: BranchRow[] = [];
    const appendArchive = (repo: ProjectRow, depth: number) => {
      const intent = disclosure.bind("archive", {
        scope: repo.sidecarId,
        id: repository(repo),
      });
      rows.push({
        kind: "archive",
        key: `archive:${repositoryKey(repo)}`,
        repo,
        depth,
        intent,
      });
      if (intent.open()) {
        for (const child of projectTree(archivedRows(repo))) {
          appendProject(child, depth + 1, undefined, true);
        }
      }
    };
    const appendProject = (
      node: ProjectBranch<ProjectRow>,
      depth: number,
      archive?: ProjectRow,
      archived = false,
    ) => {
      const intent = disclosure.bind("projectBranch", {
        scope: node.project.sidecarId,
        id: node.project.directory,
      });
      const nested = node.project.directory === repository(node.project);
      const archiveCount = archive ? archivedRows(archive).length : 0;
      const presentation = projectBranchPresentation(
        node,
        intent.open(),
        nested ? archiveCount : 0,
      );
      rows.push({
        kind: "project",
        key: node.key,
        depth,
        node,
        intent,
        archived,
        hasChildren: presentation.hasChildren,
      });
      for (const child of presentation.children) {
        appendProject(child, depth + 1, undefined, archived);
      }
      if (
        archive &&
        (presentation.archiveVisible || (!nested && archiveCount > 0))
      ) {
        appendArchive(archive, nested ? depth + 1 : depth);
      }
    };
    if (root) appendProject(root, 0, repo);
    else if (repo) appendArchive(repo, 0);
    const paths = treePaths(rows, (row) => row.depth, base);
    return rows.map((row, index) => ({ ...row, path: paths[index] }));
  }
  function ProjectGroup(
    group: {
      root?: ProjectBranch<ProjectRow>;
      archive?: ProjectRow;
      section?: Exclude<ReorderScope, "Programs">;
      path?: readonly boolean[];
    },
  ) {
    const rows = createMemo(() =>
      groupRows(group.root, group.archive, group.path)
    );
    return (
      <div
        role="group"
        class={["otk-project-tree otk-sidebar-tree", {
          "is-lifted": !!group.root && reorder.lifted(group.root.key),
          "otk-surface-lifted": !!group.root && reorder.lifted(group.root.key),
        }]}
        data-project-root={group.root?.key}
      >
        <For each={rows()} keyed={(row) => row.key}>
          {(row) => {
            const project = () => {
              const entry = row();
              return entry.kind === "project" ? entry : undefined;
            };
            const archive = () => {
              const entry = row();
              return entry.kind === "archive" ? entry : undefined;
            };
            return (
              <>
                <Show when={project()}>
                  {(entry) => (
                    <ProjectNode
                      item={entry()}
                      section={entry().key === group.root?.key
                        ? group.section
                        : undefined}
                    />
                  )}
                </Show>
                <Show when={archive()}>
                  {(entry) => (
                    <Archive
                      repo={entry().repo}
                      path={entry().path}
                      intent={entry().intent}
                    />
                  )}
                </Show>
              </>
            );
          }}
        </For>
      </div>
    );
  }
  function DropMarker(props: { section?: boolean } = {}) {
    return (
      <div
        class={["otk-project-drop", { "is-program-drop": props.section }]}
        aria-hidden="true"
      >
        <span />
      </div>
    );
  }
  const shownInactive = () =>
    inactiveOpen()
      ? roots("Inactive")
      : roots("Inactive").filter(({ project }) =>
        props.requestedInactive?.(project) !== undefined
      );
  function Branches(section: { name: Section; group?: ProgramSection }) {
    const nodes = () =>
      section.group?.nodes ??
        (section.name === "Inactive" ? shownInactive() : roots(section.name));
    const scope = () => section.group ? scopeFor(section.group) : section.name;
    const paths = createMemo(() => {
      const ordered = nodes();
      const paths = treePaths(ordered, () => 1);
      return new Map(ordered.map((node, index) => [node.key, paths[index]]));
    });
    return (
      <div
        data-project-section={section.name}
        data-reorder-section={scope()}
        class="otk-project-order-section"
      >
        <For each={nodes()} keyed={(node) => node.key}>
          {(node) => (
            <>
              <Show
                when={reorder.before(scope(), node().key)}
              >
                <DropMarker />
              </Show>
              <ProjectGroup
                root={node()}
                path={section.group ? paths().get(node().key) : undefined}
                section={scope()}
                archive={(section.name === "Active" ||
                    section.name === "Inactive") &&
                    projectLists().archiveParents.get(
                        repositoryKey(node().project),
                      )?.key ===
                      node().key
                  ? node().project
                  : undefined}
              />
            </>
          )}
        </For>
        <Show when={reorder.before(scope())}>
          <DropMarker />
        </Show>
      </div>
    );
  }
  function ProgramGroup(section: { value: ProgramSection }) {
    const id = createUniqueId();
    const { sidecarId, id: program } = section.value;
    const intent = disclosure.bind("program", {
      scope: sidecarId,
      id: program,
    });
    const programEntityKey = entityKey("program", program);
    const programEntity = () => {
      const store = props.entities?.(sidecarId);
      return store && !store.isStale ? store.get(programEntityKey) : undefined;
    };
    const state = () => lamp(props.entities?.(sidecarId), programEntityKey);
    const running = () =>
      lampRunning(props.entities?.(sidecarId), programEntityKey);
    const target = { sidecarId, id: program };
    const key = section.value.key;
    const context = () => ({ kind: "program", data: target });
    const editing = () =>
      programEditor.state.editing?.sidecarId === sidecarId &&
      programEditor.state.editing?.id === program;
    const editable = () =>
      program !== OTHER_PROGRAM_ID && !program.startsWith("pending:") &&
      !!props.mutateProgram && !collapsed();
    const addProjectLabel = () => `Add project to ${section.value.name}`;
    function addProject() {
      const action = commands.control("dialog.open", {
        id: "add-project",
        input: {
          sidecarId,
          programID: program,
          programName: section.value.name,
        },
      }, {
        target: { sidecarId, label: section.value.name },
        shown: () => true,
        unshown: "The Add project dialog did not open.",
        recovery: "Select Add project again.",
      });
      // The visible action has program-specific help, not the generic
      // dialog.open command's hint.
      return { ...action, command: undefined };
    }
    onCleanup(() => {
      programHeadings.delete(key);
      programButtons.delete(key);
    });
    return (
      <section class="otk-program-group">
        <Show
          when={reorder.before("Programs", key) ||
            (program === OTHER_PROGRAM_ID &&
              shownProgramSections().find((group) =>
                  group.id === OTHER_PROGRAM_ID
                )
                  ?.key === key &&
              reorder.before("Programs"))}
        >
          <DropMarker section />
        </Show>
        <SectionLabel
          id={program}
          programKey={key}
          label={section.value.name}
          description={props.servers.length > 1
            ? `${section.value.name} on ${
              props.servers.find((s) => s.id === sidecarId)?.label ?? sidecarId
            }`
            : undefined}
          binding={intent}
          hasContent={section.value.nodes.length > 0}
          compact={collapsed()}
          sticky={!collapsed()}
          controls={id}
          status={state()}
          light={() => (
            <StatusLight
              state={state()}
              running={running()}
              dependencies={programEntity()?.dependencies}
              unsentDrafts={programEntity()?.unsentDrafts}
            />
          )}
          unsettled={props.programs?.(sidecarId).unsettledProgram?.(program)
            ? {
              settled: "var(--otk-fg-2)",
              requested: "var(--otk-fg)",
            }
            : undefined}
          ref={(element) => {
            programHeadings.set(key, element);
            if (program !== OTHER_PROGRAM_ID) contextTarget(context)(element);
          }}
          buttonRef={(element) => programButtons.set(key, element)}
          reorder={editable() && !editing() && connectedProgram(sidecarId)
            ? reorder.handlers("Programs", key)
            : undefined}
          lift={reorder.lifted(key)}
          deferTouchMenu={reorder.defersTouchMenu(key)}
          dropTarget={reorder.onto(key)}
          control={editable() && !editing()
            ? (
              <>
                <ActionButton
                  class="otk-icon-button otk-program-add-project"
                  label={addProjectLabel()}
                  tooltip={`${addProjectLabel()} - create or add a project in this program.`}
                  action={addProject()}
                >
                  <PlusIcon />
                </ActionButton>
                <CommandMenu
                  label={`Program menu for ${section.value.name}`}
                  trigger={<MoreIcon />}
                  triggerClass="otk-program-menu-trigger"
                  targets={() => [context()]}
                />
              </>
            )
            : undefined}
          editor={editable() && editing()
            ? (
              <TitleEditor
                owner={programEditor}
                label={renameProgramTitle}
                maxLength={80}
              />
            )
            : undefined}
        />
        <div id={id} hidden={!intent.open()}>
          <Show when={intent.open()}>
            <Branches name="Active" group={section.value} />
          </Show>
        </div>
      </section>
    );
  }
  function NewProgram() {
    return (
      <SectionLabel
        label={NEW_PROGRAM}
        compact={false}
        status="none"
        editor={
          <TitleEditor
            owner={programEditor}
            label={createProgramCommand.title}
            placeholder={NEW_PROGRAM}
            maxLength={80}
            cancelOnBlur
          />
        }
      />
    );
  }
  const orphanArchives = () => projectLists().orphanArchives;
  function Archive(
    section: {
      repo: ProjectRow;
      path: readonly boolean[];
      intent: DisclosureState;
    },
  ) {
    const projects = () => archivedRows(section.repo);
    const unknown = () => repository(section.repo) === UNKNOWN_REPOSITORY;
    const label = () =>
      unknown()
        ? "Checkouts with unknown repository"
        : `Archived checkouts in ${
          props.projectLabel?.(
            section.repo.sidecarId,
            section.repo.directory,
          ) ?? projectLabel(section.repo.directory, section.repo.summary)
        }`;
    const archive = () => props.entities?.(section.repo.sidecarId);
    const key = () => entityKey("archive", archiveEntityID(section.repo));
    const archiveEntity = () => {
      const store = archive();
      return store && !store.isStale ? store.get(key()) : undefined;
    };
    const status = () => lamp(archive(), key());
    const unseenCount = () => {
      const store = archive();
      return store && !store.isStale
        ? store.get(key())?.counts.unseen ?? 0
        : null;
    };
    const description = () =>
      `${label()}, ${projects().length}, ${
        unseenCount() === null
          ? "unseen count unavailable"
          : `${unseenCount()} unseen`
      }`;
    return (
      <SectionHeader
        sidebar
        surface="row"
        origin="box"
        path={section.path}
        hasChildren={!!projects().length}
        class="otk-project-archive otk-archive-tree"
        headerClass="otk-archived-toggle"
        metaClass="otk-archived-count"
        label={unknown() ? "Unknown repository" : "Archived"}
        description={description()}
        count={projects().length}
        compact={collapsed()}
        kind="archive"
        binding={section.intent}
        data={{
          "data-rollup": status(),
          "data-unseen-count": unseenCount(),
        }}
        leading={() => (
          <StatusLight
            state={status()}
            running={lampRunning(archive(), key())}
            dependencies={archiveEntity()?.dependencies}
            unsentDrafts={archiveEntity()?.unsentDrafts}
          />
        )}
      />
    );
  }
  const discoveredDisclosure = disclosure.bind("discovered", {
    scope: "",
    id: "discovered",
  });
  const discoveredOpen = discoveredDisclosure.open;
  ownedAction(
    "projects.discovered",
    (value: boolean) => discoveredDisclosure.set(value),
    {
      arguments: { type: "boolean" },
    },
  );
  const discoveredRegion = createUniqueId();
  const inactiveRegion = createUniqueId();
  function ProjectNode(
    row: {
      item: Extract<BranchRow, { kind: "project" }> & { path: boolean[] };
      section?: Exclude<ReorderScope, "Programs">;
    },
  ) {
    const rowErrorID = `project-error-${createUniqueId()}`;
    const node = () => row.item.node;
    const project = () => node().project;
    const requestedInactive = () => props.requestedInactive?.(project());
    const marking = () =>
      requestedInactive() === undefined
        ? undefined
        : requestedInactive()
        ? "Marking inactive..."
        : "Marking active...";
    const reorderKey = node().key;
    const movable = () => !!row.section && reorderable(node());
    const lifetime = Symbol();
    if (movable()) rowLifetimes.set(reorderKey, lifetime);
    onCleanup(() => {
      if (rowLifetimes.get(reorderKey) !== lifetime) return;
      rowLifetimes.delete(reorderKey);
      headings.delete(reorderKey);
      focusButtons.delete(reorderKey);
      rowErrors.delete(reorderKey);
    });
    const renaming = () => {
      const target = renameTarget(project());
      return !!target && !!props.projectRename?.matches(target);
    };
    const editing = () => renaming() && props.projectRename!.editing;
    let root!: HTMLElement;
    let openButton: HTMLButtonElement | undefined;
    const selected = () =>
      props.selected?.sidecarId === project().sidecarId &&
      props.selected?.directory === project().directory;
    const bindFocus = selectionFocus("project", selected, () => openButton);
    createEffect(editing, (active, before) => {
      if (!active && before) {
        const returnFocus = restoreRename;
        afterFocusLayout(() => {
          if (!editing()) returnFocus?.(openButton, root);
        });
      }
    });
    const target = () => ({
      kind: "project",
      data: {
        sidecarId: project().sidecarId,
        directory: project().directory,
        discovered: projectGroup(project()) === "discovered",
        value: !(requestedInactive() ?? project().inactivePolicy ??
          project().inactive),
      },
    });
    const name = () =>
      project().displayName ??
        checkoutLabel(project().directory, project().summary);
    const duplicate = () => props.duplicateName(name());
    const key = () => entityKey("project", project().directory);
    const entities = () => props.entities?.(project().sidecarId);
    const status = () => lamp(entities(), key());
    const lampLabel = () => entityLabel(entities(), key());
    return (
      <BoundDisclosure
        kind="projectBranch"
        binding={row.item.intent}
        flat
        variant="compact"
        hasContent={() => row.item.hasChildren}
        label={`Worktrees in ${name()}`}
        tooltip={`Worktrees - ${
          row.item.intent.open() ? "hide" : "show"
        } this project's worktrees.`}
        layout={({ trigger, open: expanded, frame, titleKeys }) => (
          <TreeNode
            path={row.item.path}
            origin="box"
            class={row.item.archived ? "otk-project-archive" : undefined}
            heading={movable()
              ? {
                "data-project-root": reorderKey,
                "data-defer-touch-menu": reorder.defersTouchMenu(reorderKey)
                  ? ""
                  : undefined,
                ref: (element: HTMLDivElement) => {
                  headings.set(reorderKey, element);
                },
                ...(props.onMove && props.ready
                  ? reorder.handlers(row.section!, reorderKey)
                  : {}),
              }
              : undefined}
            compact={collapsed()}
            surface="row"
            ref={frame}
            branch={row.item.hasChildren
              ? expanded() ? "open" : "closed"
              : undefined}
            trigger={{
              variant: "cell",
              element: trigger,
              hasBox: () => row.item.hasChildren,
            }}
            frame={({ class: surface, children }) => (
              <SidebarFrame
                frame={{
                  ref: (element) => {
                    root = element;
                    bindFocus(element);
                    contextTarget(target)(element);
                    if (movable()) {
                      rowErrors.set(reorderKey, (cause) =>
                        report(cause, {
                          actionLabel: "Saving project order",
                          target: project(),
                        }));
                    }
                  },
                  class: `${surface} otk-project-row otk-sidebar-selection${
                    project().depth ? " is-subproject" : ""
                  }`,
                  selected: selected(),
                  navigation: true,
                  unsettled: projectRowPaint(
                    requestedInactive(),
                    project().unsettled,
                  ),
                  attributes: {
                    "data-project": project().directory,
                    "data-server": project().sidecarId,
                    "data-project-sessions": project().sessionIDs,
                    "data-inactive": project().inactive ? "true" : "false",
                    "data-source": project().source,
                    "data-group": projectGroup(project()),
                    "data-rollup": status(),
                    "data-summary-authority": project().summary?.authority,
                    "data-project-parent": project().topology?.parentDirectory,
                    "data-project-repo": project().topology?.repoID,
                    "data-project-availability": project().availability,
                    "data-project-archived": project().archived
                      ? "true"
                      : "false",
                  },
                }}
              >
                {children}
              </SidebarFrame>
            )}
            node={() => (
              <SidebarLampAction
                label={status() === "none"
                  ? `Open project ${name()}`
                  : `${lampLabel()}: open session in ${name()}`}
                tooltip={status() === "none"
                  ? `Project ${name()} - open its selected or default session.`
                  : `Project ${name()} - open a session with this status: ${lampLabel()}.`}
                onClick={() =>
                  void (status() === "none"
                    ? open(project())
                    : openAttention(project()))}
              >
                <ProjectLamp
                  entities={entities()}
                  directory={project().directory}
                />
              </SidebarLampAction>
            )}
            header={() => (
              <SidebarRow
                artwork={false}
                metaReserve
                tooltip={project().worktreeTitle
                  ? `${project().worktreeTitle!.tooltip}\n${
                    hints.tooltip(open.commandId)
                  }`
                  : hints.tooltip(open.commandId)}
                editing={editing()}
                mainRef={(element) => {
                  openButton = element;
                  if (movable()) focusButtons.set(reorderKey, element);
                }}
                action={{
                  class: "otk-project-open",
                  "aria-label": `Open project ${name()}${
                    project().parentLabel ? ` in ${project().parentLabel}` : ""
                  }${duplicate() ? ` on ${project().label}` : ""}${
                    project().annotation ? `, ${project().annotation}` : ""
                  }${marking() ? `, ${marking()}` : ""}`,
                  onClick: () => void open(project()),
                  onKeyDown: titleKeys,
                }}
                title={{
                  text: project().worktreeTitle?.text ?? name(),
                  pending: renaming()
                    ? props.projectRename!.state.pendingTitle
                    : undefined,
                  emphasis: !!project().unread,
                  qualifiers: [
                    ...(marking()
                      ? [{ text: marking()!, title: marking() }]
                      : []),
                    ...(!row.item.depth && project().inactive &&
                        project().parentLabel
                      ? [{
                        text: project().parentLabel!,
                        title: project().topology?.canonicalRoot,
                      }]
                      : []),
                    ...(duplicate()
                      ? [{ text: project().label, title: project().label }]
                      : []),
                  ],
                }}
                editor={editing()
                  ? (
                    <TitleEditor
                      owner={props.projectRename!}
                      label="Rename project"
                      feedbackID={rowErrorID}
                    />
                  )
                  : undefined}
                meta={
                  <Show
                    when={!collapsed() && !editing()}
                  >
                    <Show
                      when={(project().source ?? "tracked") === "tracked" &&
                        project().annotation}
                    >
                      <MetaItem rank={1}>
                        <ChromeMeta
                          class="otk-project-availability"
                          title="Availability"
                        >
                          {project().annotation}
                        </ChromeMeta>
                      </MetaItem>
                    </Show>
                    <SidebarTimer
                      class="otk-project-visit"
                      value={project().timer}
                    />
                  </Show>
                }
                control={!collapsed() && !editing()
                  ? (
                    <CommandMenu
                      class="otk-project-menu"
                      triggerClass="otk-project-menu-trigger"
                      label={`Project menu for ${name()}`}
                      tooltip={`Project actions - open the menu for ${name()}.`}
                      trigger={<MoreIcon />}
                      targets={() => [target()]}
                    />
                  )
                  : undefined}
              />
            )}
            feedback={() => (
              <SidebarFeedback>
                <Show when={renaming() && props.projectRename!.state.invalid}>
                  <TitleFeedback
                    owner={props.projectRename!}
                    id={rowErrorID}
                    expanded
                  />
                </Show>
              </SidebarFeedback>
            )}
          />
        )}
      />
    );
  }
  const rootContext = contextTarget(() => ({
    kind: "projects",
    area: true,
    data: undefined,
  }));
  return (
    <SidebarRail
      ref={(element) => {
        rootContext(element);
        props.ref?.(element);
      }}
      class={`otk-project-inbox${reorder.active() ? " is-reordering" : ""}`}
      label="Projects"
      side="left"
      bodyID={props.regionID}
      collapsed={collapsed()}
      fillNarrow={shownProgramSections().length > 0}
      width={width()}
      bodyClass="otk-inbox-scroll otk-sidebar-list"
      viewport={(element) => {
        scrollLease?.release();
        scroller = element;
        scrollLease = acquireViewport(element);
      }}
      header={
        <div class="otk-inbox-brand">
          {props.collapseToggle}
          <div class="otk-inbox-identity">
            <Show when={!collapsed()}>
              {props.history}
              <Show when={props.history}>
                <span class="otk-inbox-history-gap" aria-hidden="true" />
              </Show>
            </Show>
            <img
              class="otk-inbox-mark otk-chrome-icon"
              src={otkMark[16].href}
              srcset={otkMarkSrcset()}
              alt=""
              aria-hidden="true"
              draggable={false}
              decoding="async"
            />
            <span class="otk-inbox-mark-gap" aria-hidden="true" />
            <strong>OTK</strong>
          </div>
          <button
            type="button"
            class="otk-icon-button otk-add-project"
            aria-label="Add project"
            {...tooltip(hints.tooltip(add.commandId))}
            onClick={() =>
              void add().catch((cause) =>
                report(cause, { actionLabel: "Adding project" })
              )}
          >
            <PlusIcon />
          </button>
        </div>
      }
      leading={
        <div class="otk-inbox-leading">
          <Show when={collapsed()}>{props.history}</Show>
          <nav class="otk-inbox-commands" aria-label="Search">
            <button
              type="button"
              class="otk-inbox-search"
              aria-label="Search sessions & knowledge"
              {...tooltip(hints.tooltip("search.open"))}
              onClick={() => void commands.run("search.open")}
            >
              <ControlIcon>
                <SearchIcon class="otk-inbox-search-icon" />
              </ControlIcon>
              <Show when={!collapsed()}>Search</Show>
            </button>
          </nav>
        </div>
      }
      footer={
        <footer class="otk-inbox-footer">
          <button
            type="button"
            class="otk-icon-button otk-settings-entry"
            aria-label="Settings"
            {...tooltip(hints.tooltip("settings.open"))}
            onClick={() => void commands.run("settings.open")}
          >
            <SettingsIcon />
          </button>
          <button
            type="button"
            class="otk-icon-button otk-keys-entry"
            aria-label="Keyboard shortcuts"
            {...tooltip(hints.tooltip("help.keys"))}
            onClick={() => void commands.run("help.keys")}
          >
            <KeyboardIcon />
          </button>
          <div
            class="otk-server-connections"
            aria-label="Server connections"
          >
            <For each={props.servers} keyed={(s) => s.id}>
              {(s) => (
                <section class="otk-server-connection">
                  <ConnectionBadge
                    sidecar={s()}
                    label={!collapsed()}
                    onSettings={() => void commands.run("settings.open")}
                  />
                </section>
              )}
            </For>
          </div>
        </footer>
      }
      resizer={
        <Show when={!collapsed()}>
          {(_expanded) => {
            const native = nativeAttributes(() => resize.handlers);
            return (
              <div
                ref={native.ref}
                class="otk-inbox-resizer"
                role="separator"
                aria-label="Project column width"
                {...tooltip(
                  "Project column width - drag or use the arrow keys to resize it.",
                )}
                aria-orientation="vertical"
                tabindex={props.ready ? 0 : -1}
                aria-valuemin={bounds.min}
                aria-valuemax={bounds.max}
                aria-valuenow={width()}
                {...native.attributes}
              />
            );
          }}
        </Show>
      }
    >
      <span role="status" aria-live="polite" class="otk-project-order-status">
        {orderStatus.text()}
      </span>
      <Show
        when={shownProgramSections().length}
        fallback={
          <>
            <Show when={creating() && !collapsed()}>
              <NewProgram />
            </Show>
            <Branches name="Active" />
          </>
        }
      >
        <div class="otk-program-groups">
          <For each={shownProgramSections()} keyed={(p) => p.key}>
            {(p) => (
              <>
                <Show
                  when={p().id === OTHER_PROGRAM_ID &&
                    p().sidecarId === programEditor.state.editing?.sidecarId &&
                    creating() && !collapsed()}
                >
                  <NewProgram />
                </Show>
                <ProgramGroup value={p()} />
              </>
            )}
          </For>
          <Show
            when={creating() && !collapsed() &&
              !shownProgramSections().some((p) =>
                p.id === OTHER_PROGRAM_ID &&
                p.sidecarId === programEditor.state.editing?.sidecarId
              )}
          >
            <NewProgram />
          </Show>
          <Show
            when={reorder.before("Programs") &&
              !shownProgramSections().some((p) => p.id === OTHER_PROGRAM_ID)}
          >
            <DropMarker />
          </Show>
        </div>
      </Show>
      <For each={orphanArchives()} keyed={repositoryKey}>
        {(repo) => <ProjectGroup archive={repo()} />}
      </For>
      <Show when={projectLists().discoveredCount}>
        <SectionHeader
          sidebar
          surface="row"
          origin="box"
          path={[]}
          class="otk-discovered-section"
          headerClass="otk-discovered-toggle"
          label="Discovered"
          tooltip={`Discovered projects - ${
            discoveredOpen() ? "hide" : "show"
          } projects found on the server.`}
          description={`Discovered projects, ${projectLists().discoveredCount}`}
          count={projectLists().discoveredCount}
          compact={collapsed()}
          kind="discovered"
          binding={discoveredDisclosure}
          controls={discoveredRegion}
        />
        <section
          id={discoveredRegion}
          aria-label="Discovered projects"
          class="otk-discovered-projects"
        >
          <Branches name="Discovered" />
        </section>
      </Show>
      <Show when={projectLists().inactiveCount}>
        <SectionHeader
          sidebar
          surface="row"
          origin="box"
          path={[]}
          class="otk-inactive-section"
          headerClass="otk-inactive-toggle"
          label="Inactive"
          tooltip={hints.tooltip("projects.inactive")}
          count={projectLists().inactiveCount}
          compact={collapsed()}
          kind="inactive"
          binding={inactiveDisclosure}
          controls={inactiveRegion}
        />
        <section
          id={inactiveRegion}
          aria-label="Inactive projects"
          class="otk-inactive-projects"
          hidden={!inactiveOpen() && shownInactive().length === 0}
        >
          <Show when={inactiveOpen() || shownInactive().length > 0}>
            <Branches name="Inactive" />
          </Show>
        </section>
      </Show>
      <Show when={!collapsed()}>
        <Switch>
          <Match when={projectsState() === "loading"}>
            <PaneState placement="flow" class="otk-empty">
              <ProgressStatus text="Loading projects..." />
            </PaneState>
          </Match>
          <Match when={projectsState() === "empty"}>
            <PaneState
              class="otk-muted otk-empty"
              message="Add a project to get started."
            />
          </Match>
        </Switch>
      </Show>
      <ProgramPicker
        label={pickerLabel}
        programs={pickerRow() ? currentPrograms(pickerRow()!.sidecarId) : []}
        selected={pickerRow()?.program?.id}
        count={(id) =>
          pickerRow() ? countProgram(pickerRow()!.sidecarId, id) : 0}
        control={(control) => picker = control}
        onClose={() => setPickerKey(undefined)}
        onPick={(id) => {
          const row = pickerRow();
          if (row) {
            void assign(row, id).catch((cause) =>
              report(cause, { actionLabel: "Moving project", target: row })
            );
          }
        }}
        onCreate={(name) => {
          const row = pickerRow();
          if (!row || !props.mutateProgram) return Promise.resolve();
          return props.mutateProgram(row.sidecarId, "programs.create", {
            name,
            projects: [row.otkProjectID],
          }).then(() =>
            orderStatus.assigned(
              row.displayName ?? checkoutLabel(row.directory, row.summary),
              name,
            )
          );
        }}
      />
    </SidebarRail>
  );
}
