// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import type {
  CommandHub,
  DeliveryComposerInput,
  DeliveryVerdict,
  DraftSendCapture,
  PromptChoices,
  PromptSelection,
  PromptSource,
} from "@otk/client";
import type { Keyboard } from "../keyboard/dispatcher.ts";
import type { PromptPart } from "@otk/protocol";
import type { SessionPorts } from "./session.tsx";
import type { Chip, Draft, DraftChange } from "../components/prompt/model.ts";

export type { PromptChoices } from "@otk/client";
export type { PromptCompletion, PromptSource } from "@otk/client";
/** Consumer-owned prompt data and operations. Features never import a consumer. */
export interface PromptProps {
  owner?: import("@otk/client").ExecutionIndicator;
  sendingUnavailable?: boolean;
  value: Draft;
  connected: boolean;
  activity(): import("@otk/client").SessionActivity;
  deliveryVerdict?(input: DeliveryComposerInput): DeliveryVerdict;
  suspended?: boolean;
  /** The session owner can publish a settings-only composer until Join. */
  collapsed?: boolean;
  onJoin?(): void;
  context?: {
    agent?: string;
    model?: import("@otk/protocol").ModelRef;
    variant?: string;
  };
  onChange(value: DraftChange): Draft;
  captureSend?(draft: Draft): DraftSendCapture;
  onSubmit(
    parts: PromptPart[],
    mode: Draft["mode"],
    selection: PromptChoices,
    capture?: DraftSendCapture,
    delivery?: import("@otk/protocol").PromptDelivery,
  ): Promise<void>;
  onStop(): Promise<void>;
  /** Operation progress, read from the session feedback owner. */
  progress?(): string | undefined;
  /** The composer command's own progress, not unrelated view feedback. */
  commandProgress?(): string | undefined;
}
/** An input port keeps native selection/focus owned by the prompt component. */
export interface PromptContext extends SessionPorts {
  commands: CommandHub;
  keyboard: Keyboard;
  own(release: () => void): void;
  /** Register effects only after prior component owners have released them. */
  mount(setup: () => void | (() => void)): void;
  props: PromptProps;
  active(): boolean;
  /** Prompt-owned presentation and admission state. */
  collapsed(): boolean;
  change(
    update: DraftChange,
    caret?: number | ((draft: Draft) => number | undefined),
  ): Draft;
  /** Finish already admitted work against its retained, session-bound draft. */
  settleDraft: PromptContext["change"];
  selection(): { start: number; end: number };
  caret(): number;
  focus(event: import("../keyboard/focus.ts").ComposerFocusEvent): void;
  focused(): boolean;
  nextSelection(draft?: Draft): PromptSelection;
  ready(): Promise<void>;
  acceptFiles(files: File[]): Promise<void>;
  fail(error: unknown): void;
}
export type PromptAction =
  & {
    key: string;
    /** Hidden before the user joins. */
    needsInput?: boolean;
    label(): string;
  }
  & (
    | {
      icon(): Element;
      control: import("@otk/client").ActionControl;
      disclosure?: never;
    }
    | { disclosure(form: "bar" | "menu", onShown?: () => void): Element }
  );

/** Feature instances are per mounted prompt and retain their own async lifetime. */
export interface PromptFeature {
  ready?(): Promise<void>;
  /** Current resource work, borrowed from the feature's authoritative owner. */
  pending?(): boolean;
  source?: PromptSource;
  key?(event: KeyboardEvent): boolean;
  paste?(event: ClipboardEvent): void | Promise<void>;
  drop?(files: File[]): void | Promise<void>;
  openChip?(chip: Chip): void;
  /** Recognize an explicit local command without preparing a native send. */
  localCommand?(draft: Draft): (() => Promise<void>) | undefined;
  submit?(
    draft: Draft,
    parts: PromptPart[],
    selection: PromptChoices,
    capture?: DraftSendCapture,
  ): boolean | Promise<boolean>;
  submitted?(
    draft: Draft,
    selection: PromptChoices,
    handled: boolean,
  ): void | Promise<void>;
  enabled?(): boolean | undefined;
  label?(): string;
  placeholder?(): string;
  beforeInput?(): Element;
  /** A custom action in the extension slot, separate from built-in controls. */
  action?(): PromptAction;
  /** A control in the input's top-right corner slot. */
  corner?(): Element;
  overlay?(): Element;
}
export interface PromptDefinition {
  id: string;
  create(context: PromptContext): PromptFeature;
}
export type ComposerCapability =
  | "pickers"
  | "permissions"
  | "attach"
  | "terminal";
export class PromptRegistry {
  #features = new Map<string, PromptDefinition>();
  #composer = new Set<ComposerCapability>();
  enableComposer(capability: ComposerCapability): void {
    this.#composer.add(capability);
  }
  composerHas(capability: ComposerCapability): boolean {
    return this.#composer.has(capability);
  }
  register(feature: PromptDefinition): void {
    if (this.#features.has(feature.id)) {
      throw new Error(`Duplicate prompt feature: ${feature.id}`);
    }
    this.#features.set(feature.id, feature);
  }
  create(context: PromptContext): PromptFeature[] {
    return [...this.#features.values()].map((feature) =>
      feature.create(context)
    );
  }
}
