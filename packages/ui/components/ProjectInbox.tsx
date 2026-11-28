// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import {
  collectionState,
  createInlineRename,
  type Disclosures,
  type DisclosureState,
  errorFeedback,
  type FailureValue,
  failureValue,
  type ProjectBranch,
  projectBranchPresentation,
  projectGroup,
  projectTree,
  treePaths,
} from "@otk/client";
import {
  archiveEntityID,
  entityKey,
  OTHER_PROGRAM_ID,
  type Program,
  UNKNOWN_REPOSITORY,
} from "@otk/protocol";
import { type EntityStateStore, label as stateLabel, lamp } from "@otk/client";
import FeedbackStatus from "./FeedbackStatus.tsx";
import ProgressStatus from "./ProgressStatus.tsx";
import { EmptyState } from "./View.tsx";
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
} from "../keyboard/context.tsx";
import CommandMenu from "./CommandMenu.tsx";
import SidebarRail from "./SidebarRail.tsx";
import { contextTarget } from "./context-target.ts";
import { TreeNode } from "./Tree.tsx";
import ChromeMeta, { MetaItem, SectionHeader } from "./ChromeMeta.tsx";
import SidebarTimer from "./SidebarTimer.tsx";
import DisclosureFeedback from "./DisclosureFeedback.tsx";
import { connectionFeedback } from "./connection-light.ts";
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
  ready: boolean;
  projectsReady?: boolean;
  history?: import("solid-js").Element;
  collapseToggle?: import("solid-js").Element;
  ref?(element: HTMLElement): void;
  onOpen(project: ProjectSelection): void;
  onAttention?(project: ProjectSelection): void;
  onInactive(project: ProjectSelection, value: boolean): Promise<void>;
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
  const [error, setError] = createSignal<FailureValue>("");
  const ports = useCommandPorts(), { commands } = ports;
  const add = ownedCommand(ports, {
    id: "project.add",
    title: "Add project",
    description: "Add project - choose a directory and create a session there.",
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
    enabled: () => !collapsed() && inactiveRows().length > 0,
    run: () => inactiveDisclosure.set(!inactiveOpen()),
  });
  const hints = commandHints(ports);
  const layout = () => props.prefs.shellLayout;
  const collapsed = () => layout().leftCollapsed;
  const bounds = SHELL_WIDTHS.left;
  const resize = createResize({
    width: () => layout().leftWidth,
    ready: () => props.ready && !collapsed(),
    direction: 1,
    bounds,
    save: async (leftWidth) => {
      await props.onLayout({ leftWidth });
      setError("");
    },
    fail: (error) =>
      setError(failureValue(error, { actionLabel: "Saving project layout" })),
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
      !!input && props.projectRename?.state.pendingTitle === undefined &&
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
    enabled: (_ctx, input) => !!input && !!resetRow(input),
  });
  ownedAction(
    "project.inactive",
    (input: { sidecarId: string; directory: string; value: boolean }) =>
      props.onInactive(input, input.value),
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
  const discovered = () =>
    props.projects.filter((p) => projectGroup(p) === "discovered");
  const rows = () => props.projects.filter((p) => projectGroup(p) === "active");
  const inactiveRows = () =>
    props.projects.filter((p) => projectGroup(p) === "inactive");
  const repository = (p: ProjectRow) =>
    p.topology?.canonicalRoot ?? p.directory;
  const repositoryKey = (p: ProjectRow) =>
    JSON.stringify([p.sidecarId, repository(p)]);
  const liveRows = createMemo(() => projectTree(rows()));
  type ProgramSection = {
    key: string;
    sidecarId: string;
    id: string;
    name: string;
    auto?: boolean;
    nodes: ProjectBranch<ProjectRow>[];
  };
  const programKey = (sidecarId: string, id: string) =>
    JSON.stringify([sidecarId, id]);
  const programSections = createMemo(() => {
    const listed = props.servers.flatMap((server) =>
      (props.programs?.(server.id).programs ?? []).map((p) => ({
        key: programKey(server.id, p.id),
        sidecarId: server.id,
        id: p.id,
        name: p.name,
        auto: p.origin === "auto",
        nodes: [],
      } satisfies ProgramSection))
    );
    if (!listed.length) return [];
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
    return [
      ...listed,
      ...other.filter((p) =>
        p.nodes.length || listed.some((item) => item.sidecarId === p.sidecarId)
      ),
    ];
  });
  type Section = "Active" | "Inactive" | "Discovered";
  const roots = (section: Section) =>
    section === "Active"
      ? liveRows()
      : section === "Inactive"
      ? projectTree(inactiveRows())
      : projectTree(
        discovered().filter((p) => discoveredOpen() || p.status !== "none"),
      );
  const headings = new Map<string, HTMLDivElement>();
  const focusButtons = new Map<string, HTMLButtonElement>();
  const rowLifetimes = new Map<string, symbol>();
  const programHeadings = new Map<string, HTMLDivElement>();
  const programButtons = new Map<string, HTMLButtonElement>();
  const rowErrors = new Map<string, (cause: unknown) => void>();
  const [orderStatus, setOrderStatus] = createSignal("");
  const [programError, setProgramError] = createSignal<FailureValue>("");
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
      } else {await props.mutateProgram!(target.sidecarId, "programs.create", {
          name,
        });}
    },
    failure: (cause, target) =>
      failureValue(cause, {
        actionLabel: target.id ? "Renaming program" : "Creating program",
      }),
  });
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
    setOrderStatus("");
    await props.mutateProgram(target.sidecarId, "programs.move", {
      id: target.id,
      ...position,
    });
    const programs = currentPrograms(target.sidecarId);
    const index = programs.findIndex((program) => program.id === target.id);
    if (index >= 0) {
      setOrderStatus(
        `${programs[index].name} moved to position ${
          index + 1
        } of ${programs.length}`,
      );
    }
  };
  type ProgramStep = ProgramTarget & { delta: -1 | 1 };
  const programNeighbor = (target: ProgramStep) => {
    if (!connectedProgram(target.sidecarId)) return;
    const programs = currentPrograms(target.sidecarId);
    const index = programs.findIndex((p) => p.id === target.id);
    return index === -1 ? undefined : programs[index + target.delta];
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
      const destination =
        program.origin === "user" && props.programs?.(target.sidecarId).auto
          ? `their automatic programs, or ${OTHER_PROGRAM} if they have none`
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
  const [pickerRow, setPickerRow] = createSignal<Assignable>();
  let picker: ListPickerControl | undefined;
  const pickerLabel = "Move to program";
  const assign = async (
    row: Assignable,
    id: string | null,
    position?: ProjectMoveTarget,
  ) => {
    if (!props.mutateProgram) return;
    setOrderStatus("");
    await props.mutateProgram(row.sidecarId, "programs.assign", {
      project: row.otkProjectID,
      program: id,
      ...position,
    });
    const label = id
      ? getProgram({ sidecarId: row.sidecarId, id })?.name
      : OTHER_PROGRAM;
    if (label) {
      setOrderStatus(
        `${
          row.displayName ?? checkoutLabel(row.directory, row.summary)
        } moved to ${label}`,
      );
    }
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
      if (!row || !origin) return;
      const { right, bottom } = (headings.get(key!) ?? origin)
        .getBoundingClientRect();
      setPickerRow(() => row);
      setProgramError("");
      picker?.open(
        { x: right, y: bottom, origin, returnTo: origin },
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
      ? programSections().find((group) => scopeFor(group) === scope)
      : undefined;
  const nodesIn = (scope: Exclude<ReorderScope, "Programs">) =>
    grouped(scope) ? groupIn(scope)?.nodes ?? [] : roots(scope);
  const reorderable = (node: ProjectBranch<ProjectRow>) =>
    assignable(node.project);
  const sectionOf = (key: string) =>
    (programSections().length
      ? [
        ...programSections().map(scopeFor),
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
    setOrderStatus("");
    await props.onMove(row.sidecarId, { id: row.otkProjectID, ...target });
    queueMicrotask(() => {
      restore?.(focusable(key), origin);
      const nodes = peers(section, row.sidecarId);
      const index = nodes.findIndex((node) => node.key === key);
      if (index >= 0) {
        setOrderStatus(
          `${
            row.displayName ?? checkoutLabel(row.directory, row.summary)
          } moved to position ${index + 1} of ${nodes.length} in ${name}`,
        );
      }
    });
  }
  type Step = { sidecarId?: string; directory?: string; delta: -1 | 1 };
  const focusedProgram = () =>
    programSections().find((p) =>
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
    programSections().filter((p) => p.id !== OTHER_PROGRAM_ID);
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
      const group = programSections().find((p) =>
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
    scrollBy: (delta) => {
      if (scroller) scrollLease?.owner.input(scroller.scrollTop + delta);
    },
    move: commitDrop,
    menu: (key) => {
      const origin = focusable(key) ?? programButtons.get(key);
      if (!origin) return;
      const { left, top, width, height } = origin.getBoundingClientRect();
      origin.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          composed: true,
          cancelable: true,
          button: 2,
          clientX: left + width / 2,
          clientY: top + height / 2,
        }),
      );
    },
    failure: (key, cause) => {
      const present = rowErrors.get(key);
      if (present) present(cause);
      else {setProgramError(
          failureValue(cause, { actionLabel: "Moving a program or project" }),
        );}
    },
  });
  const archiveOwners = createMemo(() => {
    const owners = new Map<string, ProjectBranch<ProjectRow>>();
    for (const node of liveRows()) {
      const key = repositoryKey(node.project);
      if (owners.get(key)?.project.directory !== repository(node.project)) {
        owners.set(key, node);
      }
    }
    return owners;
  });
  const archivedRows = (repo: ProjectRow) =>
    props.projects.filter((p) =>
      projectGroup(p) === "archived" && p.sidecarId === repo.sidecarId &&
      repository(p) === repository(repo)
    );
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
        detachedArchive: boolean;
        archived: boolean;
      }
    );
  function groupRows(root?: ProjectBranch<ProjectRow>, repo?: ProjectRow) {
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
      if (intent.open() && !collapsed()) {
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
      const nested = archive?.directory === repository(node.project);
      const archiveCount = archive ? archivedRows(archive).length : 0;
      const presentation = projectBranchPresentation(
        node,
        intent.open(),
        archiveCount,
      );
      rows.push({
        kind: "project",
        key: node.key,
        depth,
        node,
        intent,
        archived,
        hasChildren: presentation.hasChildren &&
          (nested || node.children.length > 0),
        detachedArchive: archiveCount > 0 && !nested,
      });
      for (const child of presentation.children) {
        appendProject(child, depth + 1, undefined, archived);
      }
      if (archive && presentation.archiveVisible) {
        appendArchive(archive, nested ? depth + 1 : depth);
      }
    };
    if (root) appendProject(root, 0, repo);
    else if (repo) appendArchive(repo, 0);
    const paths = treePaths(rows, (row) => row.depth);
    return rows.map((row, index) => ({ ...row, path: paths[index] }));
  }
  function ProjectGroup(
    group: {
      root?: ProjectBranch<ProjectRow>;
      archive?: ProjectRow;
      section?: Exclude<ReorderScope, "Programs">;
    },
  ) {
    const rows = createMemo(() => groupRows(group.root, group.archive));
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
  function Branches(section: { name: Section; group?: ProgramSection }) {
    const nodes = () => section.group?.nodes ?? roots(section.name);
    const scope = () => section.group ? scopeFor(section.group) : section.name;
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
                section={scope()}
                archive={section.name === "Active" &&
                    archiveOwners().get(repositoryKey(node().project))?.key ===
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
    const state = () =>
      lamp(props.entities?.(sidecarId), entityKey("program", program));
    const target = { sidecarId, id: program };
    const key = section.value.key;
    const context = () => ({ kind: "program", data: target });
    const editing = () =>
      programEditor.state.editing?.sidecarId === sidecarId &&
      programEditor.state.editing?.id === program;
    const editable = () =>
      program !== OTHER_PROGRAM_ID && !!props.mutateProgram && !collapsed();
    onCleanup(() => {
      programHeadings.delete(key);
      programButtons.delete(key);
    });
    return (
      <section class="otk-program-group">
        <Show
          when={reorder.before("Programs", key) ||
            (program === OTHER_PROGRAM_ID &&
              programSections().find((group) => group.id === OTHER_PROGRAM_ID)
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
          open={intent.open()}
          compact={collapsed()}
          controls={id}
          status={state()}
          light={() => <StatusLight state={state()} />}
          auto={section.value.auto}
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
              <CommandMenu
                label={`Program menu for ${section.value.name}`}
                trigger={<MoreIcon />}
                triggerClass="otk-program-menu-trigger"
                targets={() => [context()]}
              />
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
          onToggle={() => intent.set(!intent.open())}
        />
        <DisclosureFeedback
          disclosure={intent}
          actionLabel="Changing program disclosure"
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
        open
        compact={false}
        controls=""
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
        onToggle={() => Promise.resolve()}
      />
    );
  }
  const orphanArchives = createMemo(() => {
    const live = new Set(rows().map(repositoryKey));
    const repos = new Map<string, ProjectRow>();
    for (const project of props.projects) {
      if (
        projectGroup(project) === "archived" &&
        !live.has(repositoryKey(project))
      ) {
        repos.set(repositoryKey(project), project);
      }
    }
    return [...repos.values()];
  });
  function Archive(
    section: {
      repo: ProjectRow;
      path: readonly boolean[];
      intent: DisclosureState;
    },
  ) {
    const expanded = () => section.intent.open();
    const setExpanded = (value: boolean) => {
      void section.intent.set(value);
    };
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
    const change = (value: boolean) => {
      setExpanded(collapsed() || value);
      if (collapsed()) {
        void props.onLayout({ leftCollapsed: false }).catch((error) =>
          setError(
            failureValue(error, {
              actionLabel: "Opening archived projects",
            }),
          )
        );
      }
    };
    return (
      <SectionHeader
        sidebar
        path={section.path}
        hasChildren={!!projects().length}
        class="otk-project-archive otk-archive-tree"
        headerClass="otk-archived-toggle"
        metaClass="otk-archived-count"
        label={unknown() ? "Unknown repository" : "Archived"}
        description={description()}
        count={projects().length}
        compact={collapsed()}
        open={expanded() && !collapsed()}
        onOpen={change}
        attributes={{
          "data-rollup": status(),
          "data-unseen-count": unseenCount(),
        }}
        leading={() => <StatusLight state={status()} />}
      />
    );
  }
  const discoveredDisclosure = disclosure.bind("discovered", {
    scope: "",
    id: "discovered",
  });
  const discoveredOpen = discoveredDisclosure.open;
  const toggleDiscovered = ownedAction(
    "projects.discovered",
    async (value: boolean) => {
      await discoveredDisclosure.set(value);
    },
    { arguments: { type: "boolean" } },
  );
  function ProjectNode(
    row: {
      item: Extract<BranchRow, { kind: "project" }> & { path: boolean[] };
      section?: Exclude<ReorderScope, "Programs">;
    },
  ) {
    const [rowError, setRowError] = createSignal<FailureValue>("");
    const rowErrorID = `project-error-${createUniqueId()}`;
    const node = () => row.item.node;
    const project = () => node().project;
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
        queueMicrotask(() => {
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
        value: !(project().inactivePolicy ?? project().inactive),
      },
    });
    const name = () =>
      project().displayName ??
        checkoutLabel(project().directory, project().summary);
    const duplicate = () => props.duplicateName(name());
    const key = () => entityKey("project", project().directory);
    const entities = () => props.entities?.(project().sidecarId);
    const status = () => lamp(entities(), key());
    const lampLabel = () => stateLabel(status());
    return (
      <TreeNode
        path={row.item.path}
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
        selected={selected()}
        label={`Worktrees in ${project().displayName}`}
        tooltip={`Worktrees - ${
          row.item.intent.open() ? "hide" : "show"
        } this project's worktrees.`}
        open={row.item.intent.open()}
        hasChildren={row.item.hasChildren}
        showEmptyToggle={row.item.detachedArchive}
        onOpen={(open) => void row.item.intent.set(open)}
        frame={({ class: surface, children }) => (
          <SidebarFrame
            frame={{
              ref: (element) => {
                root = element;
                bindFocus(element);
                contextTarget(target)(element);
                if (movable()) {
                  rowErrors.set(reorderKey, (cause) =>
                    setRowError(
                      failureValue(cause, {
                        actionLabel: "Saving project order",
                      }),
                    ));
                }
              },
              class: `${surface} otk-project-row otk-sidebar-selection${
                project().depth ? " is-subproject" : ""
              }`,
              selected: selected(),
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
                "data-project-archived": project().archived ? "true" : "false",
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
            <StatusLight
              state={status()}
              dependencies={project().dependencies}
            />
          </SidebarLampAction>
        )}
        header={() => (
          <SidebarRow
            tooltip={hints.tooltip(open.commandId)}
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
              }`,
              onClick: () => void open(project()),
            }}
            avatar={project().artwork === "avatar" &&
                (project().summary?.presentation?.name ||
                  project().summary?.presentation?.color)
              ? { name: name(), color: project().summary?.presentation?.color }
              : undefined}
            title={{
              text: name(),
              pending: renaming()
                ? props.projectRename!.state.pendingTitle
                : undefined,
              emphasis: !!project().unread,
              qualifiers: [
                ...(project().inactive && project().parentLabel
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
                  trigger="⋯"
                  targets={() => [target()]}
                  beforeRun={() => setRowError("")}
                  onError={setRowError}
                  feedbackID={rowErrorID}
                />
              )
              : undefined}
          />
        )}
        feedback={() => (
          <SidebarFeedback>
            <Show
              when={renaming()}
              fallback={
                <Show when={rowError()}>
                  <div
                    id={rowErrorID}
                    class="otk-project-error"
                  >
                    <FeedbackStatus
                      compact
                      feedback={errorFeedback(rowError())}
                    />
                  </div>
                </Show>
              }
            >
              <Show
                when={props.projectRename!.state.invalid ||
                  props.projectRename!.state.error}
              >
                <TitleFeedback
                  owner={props.projectRename!}
                  id={rowErrorID}
                  expanded
                />
              </Show>
            </Show>
            <DisclosureFeedback
              disclosure={row.item.intent}
              actionLabel="Saving project tree"
              class="otk-project-disclosure-error"
            />
          </SidebarFeedback>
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
      collapsed={collapsed()}
      fillNarrow={programSections().length > 0}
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
            <Show when={!collapsed()}>{props.history}</Show>
            <strong>OTK</strong>
          </div>
          <button
            type="button"
            class="otk-icon-button otk-add-project"
            aria-label="Add project"
            {...tooltip(hints.tooltip(add.commandId))}
            onClick={() =>
              void add().catch((error) =>
                setError(failureValue(error, { actionLabel: "Adding project" }))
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
              aria-label="Search commands"
              {...tooltip(hints.tooltip("palette.open"))}
              onClick={() => void commands.run("palette.open")}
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
            class={["otk-server-connections", {
              "has-status": !collapsed() &&
                props.servers.some((server) => !!connectionFeedback(server)),
            }]}
            aria-label="Server connections"
          >
            <For each={props.servers} keyed={(s) => s.id}>
              {(s) => (
                <section class="otk-server-connection">
                  <ConnectionBadge
                    sidecar={s()}
                    label={!collapsed()}
                    status={!collapsed()}
                    compact
                    onSettings={() => void commands.run("settings.open")}
                  />
                </section>
              )}
            </For>
          </div>
          <Show when={error()}>
            <FeedbackStatus
              class="otk-inbox-error"
              compact
              feedback={errorFeedback(error())}
            />
          </Show>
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
        {orderStatus()}
      </span>
      <Show
        when={programSections().length}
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
          <For each={programSections()} keyed={(p) => p.key}>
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
        </div>
      </Show>
      <For each={orphanArchives()} keyed={repositoryKey}>
        {(repo) => <ProjectGroup archive={repo()} />}
      </For>
      <Show when={discovered().length}>
        <SectionHeader
          sidebar
          path={[]}
          class="otk-discovered-section"
          headerClass="otk-discovered-toggle"
          label="Discovered"
          tooltip={`Discovered projects - ${
            discoveredOpen() ? "hide" : "show"
          } projects found on the server.`}
          description={`Discovered projects, ${discovered().length}`}
          count={discovered().length}
          compact={collapsed()}
          open={discoveredOpen()}
          onOpen={(value) =>
            void toggleDiscovered(value).catch((error) =>
              setError(
                failureValue(error, { actionLabel: "Saving project layout" }),
              )
            )}
        />
        <DisclosureFeedback
          disclosure={discoveredDisclosure}
          actionLabel="Saving project tree"
          class="otk-project-disclosure-error"
        />
        <section
          aria-label="Discovered projects"
          class="otk-discovered-projects"
        >
          <Branches name="Discovered" />
        </section>
      </Show>
      <Show when={!collapsed() && inactiveRows().length}>
        <SectionHeader
          sidebar
          path={[]}
          class="otk-inactive-section"
          headerClass="otk-inactive-toggle"
          label="Inactive"
          tooltip={hints.tooltip("projects.inactive")}
          count={inactiveRows().length}
          open={inactiveOpen()}
          onOpen={(value) =>
            void inactiveDisclosure.set(value).catch((error) =>
              setError(
                failureValue(error, {
                  actionLabel: "Changing inactive projects",
                }),
              )
            )}
        />
        <Show when={inactiveOpen()}>
          <section aria-label="Inactive projects" class="otk-inactive-projects">
            <Branches name="Inactive" />
          </section>
        </Show>
      </Show>
      <Show when={collapsed()}>
        <Branches name="Inactive" />
      </Show>
      <Show when={!collapsed()}>
        <Switch>
          <Match when={projectsState() === "loading"}>
            <EmptyState>
              <ProgressStatus text="Loading projects..." />
            </EmptyState>
          </Match>
          <Match when={projectsState() === "empty"}>
            <EmptyState>Add a project to get started.</EmptyState>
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
        onClose={() => setPickerRow(undefined)}
        onPick={(id) => {
          const row = pickerRow();
          if (row) {
            void assign(row, id).catch((error) =>
              setProgramError(
                failureValue(error, { actionLabel: "Moving project" }),
              )
            );
          }
        }}
        onCreate={async (name) => {
          const row = pickerRow();
          if (!row || !props.mutateProgram) return;
          await props.mutateProgram(row.sidecarId, "programs.create", {
            name,
            projects: [row.otkProjectID],
          });
          setOrderStatus(
            `${
              row.displayName ?? checkoutLabel(row.directory, row.summary)
            } moved to ${name}`,
          );
        }}
      />
      <Show when={programError()}>
        <FeedbackStatus compact feedback={errorFeedback(programError())} />
      </Show>
    </SidebarRail>
  );
}
