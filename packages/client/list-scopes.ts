// SPDX-License-Identifier: LGPL-3.0-only
import type { ProjectSelection } from "./project-navigation.ts";
import type { WindowAnchor } from "./window.ts";
import { createState, type StateFactory } from "./state.ts";
export interface ListInteraction {
  readonly query: string;
  readonly anchor?: WindowAnchor;
  readonly scrollTop: number;
  search(value: string): void;
  position(value: { anchor?: WindowAnchor; scrollTop: number }): void;
}

/** The same interaction owner for mounted standalone and retained scoped lists. */
export function createListInteraction(
  factory: StateFactory = createState,
): ListInteraction {
  const store = factory<
    { query: string; anchor?: WindowAnchor; scrollTop: number }
  >({ query: "", scrollTop: 0 });
  return {
    get query() {
      return store.state.query;
    },
    get anchor() {
      return store.state.anchor;
    },
    get scrollTop() {
      return store.state.scrollTop;
    },
    search: (value) =>
      store.update((state) => {
        state.query = value;
      }),
    position: ({ anchor, scrollTop }) =>
      store.update((state) => {
        state.anchor = anchor;
        state.scrollTop = scrollTop;
      }),
  };
}

export function createListScopes(factory?: StateFactory): {
  get(project: ProjectSelection, task?: string): ListInteraction;
  remove(server: string): void;
  clear(): void;
} {
  const scopes = new Map<string, Map<string, ListInteraction>>();
  return {
    get(project, task) {
      let server = scopes.get(project.sidecarId);
      if (!server) scopes.set(project.sidecarId, server = new Map());
      const key = JSON.stringify([project.directory, task]);
      let state = server.get(key);
      if (!state) server.set(key, state = createListInteraction(factory));
      return state;
    },
    remove: (server) => {
      scopes.delete(server);
    },
    clear: () => scopes.clear(),
  };
}
