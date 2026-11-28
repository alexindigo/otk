// SPDX-License-Identifier: LGPL-3.0-only
import "../theme.css" with { type: "text" };
import { createContext, type Element, useContext } from "solid-js";
import { DockRegistry, PartRegistry, ToolRegistry } from "./renderers.ts";
import { PromptRegistry } from "./prompt.ts";
import TooltipHost from "../components/surface/TooltipHost.tsx";
import {
  type ComposerDockDefinition,
  DialogRegistry,
  type GlobalSurfaceDefinition,
  type PanelDefinition,
  SurfaceRegistry,
  type TakeoverDefinition,
} from "./shell.ts";

/** Each consumer chooses and owns its registrations. There are no default imports. */
export interface UiRegistries {
  tools: ToolRegistry;
  parts: PartRegistry;
  prompt: PromptRegistry;
  docks: DockRegistry;
  dialogs: DialogRegistry;
  panels: SurfaceRegistry<PanelDefinition>;
  takeovers: SurfaceRegistry<TakeoverDefinition>;
  composerDocks: SurfaceRegistry<ComposerDockDefinition>;
  global: SurfaceRegistry<GlobalSurfaceDefinition>;
}
export function createUiRegistries(): UiRegistries {
  return {
    tools: new ToolRegistry(),
    parts: new PartRegistry(),
    prompt: new PromptRegistry(),
    docks: new DockRegistry(),
    dialogs: new DialogRegistry(),
    panels: new SurfaceRegistry(),
    takeovers: new SurfaceRegistry(),
    composerDocks: new SurfaceRegistry(),
    global: new SurfaceRegistry(),
  };
}
const Context = createContext<UiRegistries>();
export function UiProvider(
  props: { registries: UiRegistries; children: Element },
): Element {
  return (
    <Context value={props.registries}>
      {props.children}
      <TooltipHost />
    </Context>
  );
}
export function useUiRegistries(): UiRegistries {
  return useContext(Context);
}
