// SPDX-License-Identifier: LGPL-3.0-only
import type { Element } from "solid-js";
import type { SidecarConnection } from "@otk/client";
import type { CapabilityName } from "@otk/protocol";
import type { SessionPorts } from "./session.tsx";

export interface DialogProps<T = unknown> {
  input: T;
  close(): void;
  requestDismiss(afterClose?: () => void): void;
  guard(policy: DialogGuard): void;
  initialFocus(control: HTMLElement): void;
}
export interface DialogGuard {
  dirty?(): boolean;
  pending?(): boolean;
}
export interface DialogDefinition<T = unknown> {
  id: string;
  size?: "form" | "standard" | "editor";
  /** The registered body supplies its own scrollport. */
  contentScroll?: boolean;
  /** A preview borrows attention without hiding the editor behind it. */
  focusReturn?: "origin";
  title?: string | ((input: T) => string);
  commandId?: string;
  dirty?(input: T): boolean;
  pending?(input: T): boolean;
  reviewDetail?: string;
  /** Domain-specific dismissal after the frame has obtained any consent. */
  dismiss?(input: T, close: () => void): void;
  /** Called exactly once when this invocation stops being the open dialog,
   * by any path: dismiss, dialog.close, replacement by another dialog,
   * programmatic close, host disposal. */
  ended?(input: T): void;
  component(props: DialogProps<T>): Element;
  actions?(props: DialogProps<T>): Element;
}
export class DialogRegistry {
  #items = new Map<string, DialogDefinition>();
  register<T = unknown>(definition: DialogDefinition<T>): void {
    if (this.#items.has(definition.id)) {
      throw new Error(`Duplicate dialog: ${definition.id}`);
    }
    this.#items.set(definition.id, definition as DialogDefinition);
  }
  resolve(id: string): DialogDefinition | undefined {
    return this.#items.get(id);
  }
}
export type PanelViewState =
  | "loading"
  | { message: string; retry(): void }
  | undefined;
export interface PanelDefinition {
  description?: string;
  id: string;
  title: string;
  icon: () => Element;
  capability?: CapabilityName;
  component(): Element;
}
export interface TakeoverPorts {
  notice?: () => Element;
  focusNotice?(): void;
  opened?(home: () => HTMLElement | undefined): void;
}
export interface TakeoverDefinition {
  id: string;
  capability: CapabilityName;
  placement?: "composer" | "inline";
  component(props?: TakeoverPorts): Element;
  active?(session: SessionPorts): boolean;
}
export interface GlobalSurfaceDefinition {
  id: string;
  capability?: CapabilityName;
  component(): Element;
}
export interface ComposerDockHost {
  selection(): { sidecarId: string } | undefined;
  connection(id: string): SidecarConnection;
}
export interface ComposerDockDefinition {
  id: string;
  capability?: CapabilityName;
  /** Reactive: whether this contribution occupies space in the session pane. */
  visible(session: SessionPorts, host: ComposerDockHost): boolean;
  component(): Element;
}
/** Open collections; consumers select features, machinery knows no implementations. */
export class SurfaceRegistry<
  T extends { id: string; capability?: CapabilityName },
> {
  #items = new Map<string, T>();
  #providers = new Set<() => readonly T[]>();
  register(definition: T): void {
    if (this.#items.has(definition.id)) {
      throw new Error(`Duplicate surface: ${definition.id}`);
    }
    this.#items.set(definition.id, definition);
  }
  available(supports: (capability: CapabilityName) => boolean): T[] {
    const items = new Map(this.#items);
    for (const provider of this.#providers) {
      for (const item of provider()) {
        if (!items.has(item.id)) items.set(item.id, item);
      }
    }
    return [...items.values()].filter((item) =>
      !item.capability || supports(item.capability)
    );
  }
  contribute(provider: () => readonly T[]): () => void {
    this.#providers.add(provider);
    return () => {
      this.#providers.delete(provider);
    };
  }
}
