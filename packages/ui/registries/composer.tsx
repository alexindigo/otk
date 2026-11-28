// SPDX-License-Identifier: LGPL-3.0-only
import { createContext, type Element, useContext } from "solid-js";

const Context = createContext<() => boolean>(() => false);
/** The composer slot borrows draft presence from its owner for attention chrome. */
export function ComposerProvider(props: {
  draftKept(): boolean;
  children: Element;
}): Element {
  return <Context value={props.draftKept}>{props.children}</Context>;
}
export function useComposer(): () => boolean {
  return useContext(Context);
}
