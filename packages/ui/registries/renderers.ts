// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import { externalToolTarget } from "@otk/client";
export interface WorkTime {
  start?: number;
  end?: number;
  liveEligible?: boolean;
}
/** Alternate headings can borrow the existing record body and disclosure. */
export interface PartRowSlots {
  label: string;
  /** Use the whole heading track when the detail has its own row. */
  fullLabel?: boolean;
  required?: () => boolean;
  tone?: "danger";
  trail?: () => Element;
  detail?: () => Element;
  extra?: () => Element;
}
/** Feature-declared facts for the Work log strip and panel (D74). */
export interface WorkRunFacts {
  lane?: "thinking" | "delegation";
  label: string;
  agent?: string;
  failureReason?: string;
  /** Stable failure identity declared by the tool record presenter. */
  toolError?: {
    tool: string;
    kind: NonNullable<
      ReturnType<typeof import("@otk/client").toolFailureEvidence>
    >["kind"];
    message: string;
  };
  merge?: {
    key: string;
    verb: string;
    noun: string;
    plural: string;
    keep?: "latest";
  };
  child?: string;
}
export interface PartPresentation {
  /** Neutral record facts supplied by the part owner for enclosing-frame folds. */
  activity?: import("@otk/protocol").Activity;
  /** Ordinary answer prose, eligible for its source's reply-start boundary. */
  prose?: boolean;
  work?: WorkTime;
  run?: WorkRunFacts;
  /** Recorded busy/wait evidence, separate from work-log membership. */
  timing?: import("@otk/protocol").SegmentTimingEvidence;
  text?: string;
  /** Cheap availability; text may be a lazy getter evaluated only for copy/preview. */
  copyable?: boolean;
  hidden?: boolean;
  /** Its row must be visible even when an enclosing group defaults closed. */
  required?: boolean;
  /** A retained failure owns the reply's full facts, not its legacy error copy. */
  failure?: import("@otk/protocol").PublicFailure;
  /** Flow directly in the transcript rather than inside a message bubble. */
  frame?: "transcript";
}
import type {
  CapabilityName,
  DisclosureCategory,
  ExternalCall,
  ExternalPart,
  Part,
  PartKinds,
  PathSemantics,
  PermissionRequest,
  Preferences,
  ToolCall,
  ToolKinds,
} from "@otk/protocol";

/** Inputs passed to every tool renderer; behavior belongs to injected callbacks. */
export interface ToolProps {
  call: ToolCall;
  turnLive?: boolean;
  live?: boolean;
  row?: PartRowSlots;
  genericOutput: boolean;
  directory?: string;
  waiting: boolean;
  prefs: Preferences;
  /** Legacy input; renderers measure their own available content width. */
  paneWidth?: number;
  onOpenChild(id: string): void;
}
export type ToolRenderer = (props: ToolProps) => Element;
export interface ToolPresentation {
  icon: () => Element;
  verb: string;
  target?: string;
  entity?: { label: string; sessionID?: string };
  summary?: string;
  changes?: { additions: number; deletions: number };
  category?: DisclosureCategory;
  runs?: { noun: string; plural: string; keep?: "latest" };
  /** Feature-owned copy sources; the frame never dispatches concrete tools. */
  copy?: { command?: string; path?: string; paths?: string };
}
/** Keep the full summary available without showing it again as secondary text. */
export function toolBrief(
  call: ToolCall,
  presentation?: ToolPresentation,
): string | undefined {
  const summary = presentation?.summary;
  if (
    call.tool === "external" && summary && summary === call.summary &&
    presentation?.target &&
    presentation.target === externalToolTarget({ ...call, input: undefined })
  ) return undefined;
  return summary;
}

export interface PresentationContext {
  directory?: string;
  paths?: PathSemantics;
  prefs?: Preferences;
}
export type ToolRenderProps<K extends keyof ToolKinds> =
  & Omit<ToolProps, "call">
  & {
    call: ToolKinds[K];
  };

/** Typed OTK kinds and external names have independent registration namespaces. */
export class ToolRegistry {
  #typed = new Map<string, ToolRenderer>();
  #external = new Map<string, ToolRenderer>();
  #fallback?: ToolRenderer;
  #presentations = new Map<
    string,
    (call: ToolCall, context: PresentationContext) => ToolPresentation
  >();
  registerTyped<K extends keyof ToolKinds>(
    tool: K,
    component: (props: ToolRenderProps<K>) => Element,
    presentation?: (
      call: ToolKinds[K],
      context: PresentationContext,
    ) => ToolPresentation,
  ): void {
    if (this.#typed.has(tool)) throw new Error(`Duplicate tool: ${tool}`);
    this.#typed.set(tool, component as ToolRenderer);
    if (presentation) {
      this.#presentations.set(
        `typed:${tool}`,
        presentation as (
          call: ToolCall,
          context: PresentationContext,
        ) => ToolPresentation,
      );
    }
  }
  register(
    name: string,
    component: (
      props: Omit<ToolProps, "call"> & { call: ExternalCall },
    ) => Element,
    presentation?: (
      call: ExternalCall,
      context: PresentationContext,
    ) => ToolPresentation,
  ): void {
    if (this.#external.has(name)) throw new Error(`Duplicate tool: ${name}`);
    this.#external.set(name, component as ToolRenderer);
    if (presentation) {
      this.#presentations.set(
        `external:${name}`,
        presentation as (
          call: ToolCall,
          context: PresentationContext,
        ) => ToolPresentation,
      );
    }
  }
  fallback(component: ToolRenderer): void {
    if (this.#fallback) throw new Error("Duplicate tool fallback");
    this.#fallback = component;
  }
  resolve(call: ToolCall): ToolRenderer | undefined {
    return (call.tool === "external"
      ? this.#external.get(call.name)
      : this.#typed.get(call.tool)) ?? this.#fallback;
  }
  presentation(
    call: ToolCall,
    context: PresentationContext = {},
  ): ToolPresentation {
    const present = this.#presentations.get(
      call.tool === "external" ? `external:${call.name}` : `typed:${call.tool}`,
    );
    if (present) return present(call, context);
    if (call.tool === "external") {
      const target = externalToolTarget(call);
      return {
        icon: () => null,
        verb: call.name,
        ...(target ? { target } : {}),
        summary: call.summary === call.name
          ? undefined
          : call.summary || undefined,
      };
    }
    return {
      icon: () => null,
      verb: call.tool,
      summary: call.title,
    };
  }
}

/** Inputs for a message part, independent of its consumer or session model. */
export interface PartProps {
  row?: PartRowSlots;
  part: Part;
  prefs: Preferences;
  streaming: boolean;
  turnLive?: boolean;
  directory?: string;
  permissions: PermissionRequest[];
  preparedTool?: { call: ToolCall; waiting: boolean };
  /** Legacy input; renderers measure their own available content width. */
  paneWidth?: number;
  onOpenChild(id: string): void;
  user: boolean;
  pending?: boolean;
  /** Original context-record clock, supplied by its canonical message owner. */
  recordTime?: number;
  /** Producer-supplied terminal instant; never inferred from record observation. */
  failureTime?: number;
}
export type PartRenderer = (props: PartProps) => Element;
export class PartRegistry {
  #typed = new Map<string, PartRenderer>();
  #external = new Map<string, PartRenderer>();
  #fallback?: PartRenderer;
  #fallbackPresentation?: (part: Part, prefs: Preferences) => PartPresentation;
  #presentations = new Map<
    string,
    (
      part: Part,
      prefs: Preferences,
      context: PresentationContext,
    ) => PartPresentation
  >();
  registerTyped<K extends keyof PartKinds>(
    kind: K,
    component: (
      props: Omit<PartProps, "part"> & { part: PartKinds[K] },
    ) => Element,
    presentation?: (
      part: PartKinds[K],
      prefs: Preferences,
      context: PresentationContext,
    ) => PartPresentation,
  ): void {
    if (this.#typed.has(kind)) throw new Error(`Duplicate part: ${kind}`);
    this.#typed.set(kind, component as PartRenderer);
    if (presentation) {
      this.#presentations.set(
        `typed:${kind}`,
        presentation as (
          part: Part,
          prefs: Preferences,
          context: PresentationContext,
        ) => PartPresentation,
      );
    }
  }
  register(
    name: string,
    component: (
      props: Omit<PartProps, "part"> & { part: ExternalPart },
    ) => Element,
    presentation?: (part: ExternalPart, prefs: Preferences) => PartPresentation,
  ): void {
    if (this.#external.has(name)) throw new Error(`Duplicate part: ${name}`);
    this.#external.set(name, component as PartRenderer);
    if (presentation) {
      this.#presentations.set(
        `external:${name}`,
        presentation as (part: Part, prefs: Preferences) => PartPresentation,
      );
    }
  }
  fallback(
    component: PartRenderer,
    presentation?: (part: Part, prefs: Preferences) => PartPresentation,
  ): void {
    if (this.#fallback) throw new Error("Duplicate part fallback");
    this.#fallback = component;
    this.#fallbackPresentation = presentation;
  }
  resolve(part: Part): PartRenderer | undefined {
    return (part.kind === "external"
      ? this.#external.get(part.name)
      : this.#typed.get(part.kind)) ?? this.#fallback;
  }
  presentation(
    part: Part,
    prefs: Preferences,
    context: PresentationContext = {},
  ): PartPresentation {
    const external = part.kind === "external";
    const registered = external
      ? this.#external.has(part.name)
      : this.#typed.has(part.kind);
    return this.#presentations.get(
      external ? `external:${part.name}` : `typed:${part.kind}`,
    )?.(part, prefs, context) ??
      (!registered ? this.#fallbackPresentation?.(part, prefs) : undefined) ??
      {};
  }
}

/** A dock owns its renderer; composition supplies content and callbacks by ID. */
export interface DockDefinition {
  id: string;
  capability?: CapabilityName;
  render(inputs: Readonly<Record<string, Element>>): Element;
}
export class DockRegistry {
  #docks = new Map<string, DockDefinition>();
  register(dock: DockDefinition): void {
    if (this.#docks.has(dock.id)) throw new Error(`Duplicate dock: ${dock.id}`);
    this.#docks.set(dock.id, dock);
  }
  available(capabilities: readonly CapabilityName[]): DockDefinition[] {
    return [...this.#docks.values()].filter((dock) =>
      !dock.capability || capabilities.includes(dock.capability)
    );
  }
}
