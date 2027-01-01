// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import type {
  CommandHub,
  DeliveryComposerInput,
  DeliveryVerdict,
  DraftSendCapture,
  PromptChoices,
  PromptSelection,
  PromptSelectionContext,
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
  ownerDetails?: import("@otk/client").OwnerDetails;
  onManageOwnerProviders?(): void;
  onOpenOwnerDrain?(owner: import("@otk/client").ExecutionIndicator): void;
  sendingUnavailable?: string;
  /** Whether normal prompt sends can enter the durable Prompt Ledger while reconnecting. */
  canEnqueue?: boolean;
  value: Draft;
  connected: boolean;
  activity(): import("@otk/client").SessionActivity;
  deliveryVerdict?(input: DeliveryComposerInput): DeliveryVerdict;
  suspended?: boolean;
  /** The session owner can publish a settings-only composer until Join. */
  collapsed?: boolean;
  onJoin?(): void;
  context?: PromptSelectionContext["context"];
  onChange(value: DraftChange): Draft;
  /** Capture the shown draft for work that may finish after navigation. */
  captureDraftWriter?(): PromptProps["onChange"];
  captureSend?(draft: Draft): DraftSendCapture;
  onSubmit(
    parts: PromptPart[],
    mode: Draft["mode"],
    selection: PromptChoices,
    capture?: DraftSendCapture,
    delivery?: import("@otk/protocol").PromptDelivery,
  ): Promise<void>;
  onStop(mode?: import("@otk/client").StopMode): Promise<void>;
  /** Operation progress, read from the session feedback owner. */
  progress?(): string | undefined;
  /** Only retained composer submissions can drive the primary action. */
  submitProgress?(): string | undefined;
  /** The composer command's own progress, not unrelated view feedback. */
  commandProgress?(): string | undefined;
}
/** An input port keeps native selection/focus owned by the prompt component. */
export interface ComposerBindings extends SessionPorts {
  commands: CommandHub;
  keyboard: Keyboard;
  own(release: () => void): void;
  /** Register effects only after prior component owners have released them. */
  mount(setup: () => void | (() => void)): void;
  props: PromptProps;
  onSubmit: PromptProps["onSubmit"];
  active(): boolean;
  /** Prompt-owned presentation and admission state. */
  collapsed(): boolean;
  change(
    update: DraftChange,
    caret?: number | ((draft: Draft) => number | undefined),
  ): Draft;
  /** Finish already admitted work against its retained, session-bound draft. */
  settleDraft: ComposerBindings["change"];
  captureDraftWriter(): PromptProps["onChange"];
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
  openChip?(chip: Chip, remove: () => void): void | Promise<void>;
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
  /** True when the current draft requires a live connected harness (not offline ledger admission). */
  requiresConnection?(): boolean;
  label?(): string;
  placeholder?(): string;
  beforeInput?(): Element;
  /** A custom action in the extension slot, separate from built-in controls. */
  action?(): PromptAction;
  /** A control in the input's top-right corner slot. */
  corner?(): Element;
  overlay?(): Element;
}
type FeaturePorts = Omit<ComposerBindings, "props"> & {
  props: Pick<PromptProps, "value" | "connected" | "suspended">;
};
export type PromptContext<K extends keyof FeaturePorts> = Pick<
  FeaturePorts,
  K
>;
export interface PromptDefinition<K extends keyof FeaturePorts> {
  id: string;
  ports: readonly K[];
  create(context: PromptContext<K>): PromptFeature;
}
export type ComposerCapability =
  | "pickers"
  | "permissions"
  | "attach"
  | "terminal";

/** Compose prompt ports without evaluating the owner's live getters. */
export function mergePromptPorts<
  Base extends object,
  Extensions extends object,
>(
  base: Base | undefined,
  extensions: Extensions,
): Omit<Base, keyof Extensions> & Extensions {
  return Object.defineProperties({}, {
    ...(base && Object.getOwnPropertyDescriptors(base)),
    ...Object.getOwnPropertyDescriptors(extensions),
  }) as Omit<Base, keyof Extensions> & Extensions;
}

export class PromptRegistry {
  #features = new Map<string, (context: FeaturePorts) => PromptFeature>();
  #composer = new Set<ComposerCapability>();
  enableComposer(capability: ComposerCapability): void {
    this.#composer.add(capability);
  }
  composerHas(capability: ComposerCapability): boolean {
    return this.#composer.has(capability);
  }
  register<const K extends keyof FeaturePorts>(
    feature: PromptDefinition<K>,
  ): void {
    if (this.#features.has(feature.id)) {
      throw new Error(`Duplicate prompt feature: ${feature.id}`);
    }
    this.#features.set(feature.id, (context) => {
      const selected = {} as PromptContext<K>;
      for (const key of feature.ports) {
        Object.defineProperty(selected, key, {
          enumerable: true,
          configurable: true,
          get: () => context[key],
        });
      }
      return feature.create(selected);
    });
  }
  create(context: ComposerBindings): PromptFeature[] {
    const props = context.props;
    const ports = mergePromptPorts(context, {
      props: {
        get value() {
          return props.value;
        },
        get connected() {
          return props.connected;
        },
        get suspended() {
          return props.suspended;
        },
      },
    });
    return [...this.#features.values()].map((create) => create(ports));
  }
}
