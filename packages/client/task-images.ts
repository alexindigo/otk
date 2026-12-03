// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ImageSource,
  RpcParams,
  TaskImageItem,
  TaskImagePage,
} from "@otk/protocol";
import { compareDiscovery, lamp } from "./entity-state.ts";
import { createState, type StateFactory } from "./state.ts";
import type { TaskMember } from "./task-navigation.ts";
import type { Rpc } from "./rpc.ts";

type Input = RpcParams<"images.list">;
type ImageMember = Pick<TaskMember, "id" | "title" | "lamp" | "dependencies">;
export type ImageGroup = TaskImagePage & ImageMember & { loading?: boolean };
export type ImagePosition = { group: ImageGroup; item: TaskImageItem };
type State = {
  groups: ImageGroup[];
  source: ImageSource;
  filter: string;
  loading: boolean;
  selected?: ImagePosition;
};
const sameImage = (a: TaskImageItem, b: TaskImageItem) =>
  a.messageID === b.messageID && a.partID === b.partID;

export interface TaskImages {
  readonly state: State;
  subscribe(listener: (state: State) => void): () => void;
  groups(): ImageGroup[];
  sequence(): ImagePosition[];
  select(position: ImagePosition | undefined): void;
  index(position: ImagePosition): number;
  load(members?: readonly ImageMember[], reset?: boolean): Promise<void>;
  older(id: string): Promise<void>;
  members(members: readonly ImageMember[]): void | Promise<void>;
  source(source: ImageSource): void | Promise<void>;
  filter(filter: string): void | Promise<void>;
  position(): { index: number; total: number };
  step(delta: -1 | 1): Promise<void>;
  dispose(): void;
}

/** Paged image metadata only. It never acquires or subscribes to transcript bodies. */
type ImageRead = (
  input: Input,
  signal: AbortSignal,
) => Promise<TaskImagePage[]>;
export function createTaskImages(
  options:
    & {
      reportFailure(error: unknown): void;
      factory?: StateFactory;
    }
    & ({ read: ImageRead; rpc?: never } | {
      rpc: Pick<Rpc, "call">;
      read?: never;
    }),
): TaskImages {
  const readPage: ImageRead = options.read ??
    ((input, signal) => options.rpc!.call("images.list", input, signal));
  const binding = (options.factory ?? createState)({ revision: 0 });
  let value: State = {
    groups: [],
    source: "attached",
    filter: "",
    loading: false,
  };
  const publish = (next: Partial<State>) => {
    value = { ...value, ...next };
    binding.update((s) => s.revision++);
  };
  const read = () => {
    void binding.state.revision;
    return value;
  };
  let scope = new AbortController(),
    members: readonly ImageMember[] = [],
    closed = false;
  let inflight: Promise<void> | undefined, refreshAgain = false;
  const order = (groups: ImageGroup[]) =>
    groups.sort((a, b) =>
      compareDiscovery(
        { status: lamp(a.lamp), time: a.items[0]?.created ?? 0 },
        { status: lamp(b.lamp), time: b.items[0]?.created ?? 0 },
      ) || a.id.localeCompare(b.id)
    );
  const groups = () => read().groups.filter((group) => group.items.length > 0);
  const sequence = () =>
    groups().flatMap((group) => group.items.map((item) => ({ group, item })));
  const query = (sessions: Input["sessions"]): Input => ({
    sessions,
    source: value.source,
    filter: value.filter.trim(),
    limit: 12,
  });
  function replaceGroups(next: ImageGroup[]) {
    const selected = value.selected;
    const group = selected &&
      next.find((group) => group.id === selected.group.id);
    const item = group &&
      group.items.find((item) => sameImage(item, selected!.item));
    publish({
      groups: order(next),
      selected: group && item ? { group, item } : undefined,
    });
  }
  function load(next = members, reset = false): Promise<void> {
    if (closed) return Promise.resolve();
    members = next;
    if (reset) {
      scope.abort();
      scope = new AbortController();
      inflight = undefined;
      refreshAgain = false;
      publish({ groups: [], selected: undefined });
    }
    if (inflight) {
      refreshAgain = true;
      return inflight;
    }
    const signal = scope.signal;
    publish({ loading: true });
    const run = async () => {
      try {
        const ids = members.map(({ id }) => ({ id }));
        const pages = (await Promise.all(
          Array.from(
            { length: Math.ceil(ids.length / 32) },
            (_, i) => readPage(query(ids.slice(i * 32, (i + 1) * 32)), signal),
          ),
        )).flat();
        if (signal.aborted) return;
        replaceGroups(members.flatMap((member) => {
          const page = pages.find(({ id }) => id === member.id);
          if (!page) return [];
          const old = value.groups.find(({ id }) => id === member.id);
          const keep = old && old.items.length > page.items.length &&
            old.count === page.count &&
            !!page.items[0] && sameImage(old.items[0], page.items[0]);
          return [{
            ...page,
            ...member,
            ...(keep ? { items: old.items, next: old.next } : {}),
          }];
        }));
      } catch (error) {
        if (!signal.aborted) options.reportFailure(error);
      } finally {
        if (!signal.aborted) {
          inflight = undefined;
          publish({ loading: false });
          if (refreshAgain) {
            refreshAgain = false;
            void load();
          }
        }
      }
    };
    return inflight = run();
  }
  async function older(id: string) {
    const group = value.groups.find((g) => g.id === id && !g.loading),
      before = group?.next;
    if (!before || !group || closed) return;
    const signal = scope.signal;
    replaceGroups(
      value.groups.map((g) => g.id === id ? { ...g, loading: true } : g),
    );
    try {
      const [page] = await readPage(query([{ id, before }]), signal);
      if (!signal.aborted && page) {
        replaceGroups(value.groups.map((g) =>
          g.id === id
            ? {
              ...g,
              ...page,
              next: page.next,
              loading: false,
              items: [
                ...g.items,
                ...page.items.filter((item) =>
                  !g.items.some((old) => sameImage(old, item))
                ),
              ],
            }
            : g
        ));
      }
    } catch (error) {
      if (!signal.aborted) options.reportFailure(error);
    } finally {
      if (!signal.aborted) {
        replaceGroups(
          value.groups.map((g) => g.id === id ? { ...g, loading: false } : g),
        );
      }
    }
  }
  const index = (position: ImagePosition) =>
    sequence().findIndex((p) =>
      p.group.id === position.group.id && sameImage(p.item, position.item)
    );
  const select = (selected: ImagePosition | undefined) => publish({ selected });
  return {
    get state() {
      return read();
    },
    subscribe: (listener) => binding.subscribe(() => listener(value)),
    groups,
    sequence,
    select,
    index,
    load,
    older,
    members(next: readonly ImageMember[]) {
      const changed = next.map((m) => m.id).join("\n") !==
        members.map((m) => m.id).join("\n");
      members = next;
      if (changed) return load(next, true);
      replaceGroups(value.groups.flatMap((g) => {
        const m = next.find((m) => m.id === g.id);
        return m ? [{ ...g, ...m }] : [];
      }));
    },
    source(source: ImageSource) {
      if (source !== value.source) {
        publish({ source });
        return load(members, true);
      }
    },
    filter(filter: string) {
      if (filter !== value.filter) {
        publish({ filter });
        return load(members, true);
      }
    },
    position() {
      const selected = read().selected;
      let offset = 0;
      for (const group of groups()) {
        if (group.id === selected?.group.id) {
          return {
            index: offset + group.items.findIndex((i) =>
              sameImage(i, selected.item)
            ) + 1,
            total: groups().reduce((n, g) => n + g.count, 0),
          };
        }
        offset += group.count;
      }
      return { index: 0, total: offset };
    },
    async step(delta: -1 | 1) {
      const current = value.selected;
      if (!current) return;
      const group = value.groups.find((g) => g.id === current.group.id);
      if (
        delta === 1 && group?.next &&
        sameImage(group.items.at(-1)!, current.item)
      ) {
        const loaded = group.items.length;
        await older(group.id);
        if (
          (value.groups.find((g) => g.id === group.id)?.items.length ?? 0) <=
            loaded
        ) return;
      } else if (
        delta === -1 && group?.items[0] &&
        sameImage(group.items[0], current.item)
      ) {
        const previous = groups()[
          groups().findIndex((g) => g.id === group.id) - 1
        ];
        if (previous) {
          let next = previous.next;
          while (next && !closed) {
            await older(previous.id);
            const updated = value.groups.find((g) => g.id === previous.id)
              ?.next;
            if (JSON.stringify(next) === JSON.stringify(updated)) return;
            next = updated;
          }
        }
      }
      if (
        !closed && value.selected && index(value.selected) === index(current)
      ) {
        const next = sequence()[index(current) + delta];
        if (next) select(next);
      }
    },
    dispose() {
      closed = true;
      scope.abort();
    },
  };
}

export function imageMessageBlocks(group: ImageGroup): TaskImageItem[][] {
  const blocks = new Map<string, TaskImageItem[]>();
  for (const item of group.items) {
    blocks.set(item.messageID, [...blocks.get(item.messageID) ?? [], item]);
  }
  return [...blocks.values()];
}

export const imageWho = (item: TaskImageItem) =>
  item.source === "attached"
    ? "You"
    : item.agent
    ? `Read by ${item.agent}`
    : "Read by the agent";
