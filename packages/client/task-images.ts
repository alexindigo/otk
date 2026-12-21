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
import type { ReadState } from "./collection-state.ts";
import { actionFeedback, errorFeedback } from "./failure-features.ts";
import type { Feedback } from "./failures.ts";

type Input = RpcParams<"images.list">;
type ImageMember = Pick<TaskMember, "id" | "title" | "lamp" | "dependencies">;
export type ImageGroup = TaskImagePage & ImageMember & {
  paging?: ReadState<undefined>;
};
export type ImagePosition = { group: ImageGroup; item: TaskImageItem };
type State = {
  list: ReadState<ImageGroup[]>;
  source: ImageSource;
  filter: string;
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

export type TaskImagesListAction =
  | { kind: "empty" }
  | { kind: "unsupported" }
  | { kind: "ready" }
  | { kind: "follow-up"; delayMs: number };

/** Classify task-image list settlement and bounded follow-up scheduling when coverage is incomplete. */
export function classifyTaskImagesList(
  groups: readonly Pick<ImageGroup, "unsupported" | "complete" | "items">[],
  followUpAttempt: number,
  maxFollowUps: number,
  followUpDelayMs: number,
): TaskImagesListAction {
  if (groups.length === 0) return { kind: "empty" };
  if (groups.every((g) => g.unsupported)) return { kind: "unsupported" };
  if (groups.some((g) => !g.complete)) {
    if (followUpAttempt < maxFollowUps) {
      return { kind: "follow-up", delayMs: followUpDelayMs };
    }
    return groups.some((g) => g.items.length > 0)
      ? { kind: "ready" }
      : { kind: "empty" };
  }
  return groups.some((g) => g.items.length > 0)
    ? { kind: "ready" }
    : { kind: "empty" };
}

/** Paged image metadata only. It never acquires or subscribes to transcript bodies. */
type ImageRead = (
  input: Input,
  signal: AbortSignal,
) => Promise<TaskImagePage[]>;
export function createTaskImages(
  options:
    & {
      factory?: StateFactory;
      followUpDelayMs?: number;
      maxFollowUps?: number;
    }
    & ({ read: ImageRead; rpc?: never } | {
      rpc: Pick<Rpc, "call">;
      read?: never;
    }),
): TaskImages {
  const followUpDelayMs = options.followUpDelayMs ?? 250;
  const maxFollowUps = options.maxFollowUps ?? 10;
  const readPage: ImageRead = options.read ??
    ((input, signal) => options.rpc!.call("images.list", input, signal));
  const binding = (options.factory ?? createState)({ revision: 0 });
  let value: State = {
    list: { tag: "loading" },
    source: "attached",
    filter: "",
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
  let followUpTimer: ReturnType<typeof setTimeout> | undefined;
  let followUpAttempt = 0;
  const clearFollowUp = () => {
    if (followUpTimer !== undefined) {
      clearTimeout(followUpTimer);
      followUpTimer = undefined;
    }
  };
  const order = (groups: ImageGroup[]) =>
    groups.sort((a, b) =>
      compareDiscovery(
        { status: lamp(a.lamp), time: a.items[0]?.created ?? 0 },
        { status: lamp(b.lamp), time: b.items[0]?.created ?? 0 },
      ) || a.id.localeCompare(b.id)
    );
  const rows = () => value.list.value ?? [];
  const groups = () =>
    (read().list.value ?? []).filter((group) => group.items.length > 0);
  const sequence = () =>
    groups().flatMap((group) => group.items.map((item) => ({ group, item })));
  const query = (sessions: Input["sessions"]): Input => ({
    sessions,
    source: value.source,
    filter: value.filter.trim(),
    limit: 12,
  });
  function replaceGroups(next: ImageGroup[], list?: ReadState<ImageGroup[]>) {
    const selected = value.selected;
    const group = selected &&
      next.find((group) => group.id === selected.group.id);
    const item = group &&
      group.items.find((item) => sameImage(item, selected!.item));
    publish({
      list: list ??
        { ...value.list, value: order(next) } as ReadState<ImageGroup[]>,
      selected: group && item ? { group, item } : undefined,
    });
  }
  const failed = (error: unknown, run: () => void): Feedback => ({
    ...(actionFeedback(error, { actionLabel: "Finding images" }) ??
      errorFeedback("Images unavailable")!),
    action: { label: "Retry", run },
  });
  function load(next = members, reset = false, retry?: Input[]): Promise<void> {
    if (closed) return Promise.resolve();
    members = next;
    clearFollowUp();
    if (reset) {
      scope.abort();
      scope = new AbortController();
      inflight = undefined;
      refreshAgain = false;
      followUpAttempt = 0;
      publish({ selected: undefined });
    }
    if (inflight) {
      refreshAgain = true;
      return inflight;
    }
    const signal = scope.signal;
    const ids = members.map(({ id }) => ({ id }));
    const inputs = retry ?? Array.from(
      { length: Math.ceil(ids.length / 32) },
      (_, i) => query(ids.slice(i * 32, (i + 1) * 32)),
    );
    const keepPages = !reset;
    const run = async () => {
      try {
        if (signal.aborted) return;
        const pages = (await Promise.all(inputs.map((input) =>
          readPage(input, signal)
        ))).flat();
        if (signal.aborted) return;
        const groups = order(members.flatMap((member) => {
          const page = pages.find(({ id }) => id === member.id);
          if (!page) return [];
          const old = keepPages && rows().find(({ id }) => id === member.id);
          const keep = old && old.items.length > page.items.length &&
            old.count === page.count &&
            !!page.items[0] && sameImage(old.items[0], page.items[0]);
          return [{
            ...page,
            ...member,
            ...(keep ? { items: old.items, next: old.next } : {}),
          }];
        }));
        const action = classifyTaskImagesList(
          groups,
          followUpAttempt,
          maxFollowUps,
          followUpDelayMs,
        );
        if (action.kind === "follow-up") {
          replaceGroups(groups, { tag: "loading", value: groups });
          followUpAttempt++;
          clearFollowUp();
          followUpTimer = setTimeout(() => {
            followUpTimer = undefined;
            if (!closed && !signal.aborted) void load(members, false);
          }, action.delayMs);
        } else {
          followUpAttempt = 0;
          replaceGroups(
            groups,
            action.kind === "unsupported"
              ? { tag: "unsupported" }
              : { tag: action.kind, value: groups },
          );
        }
      } catch (error) {
        if (signal.aborted) return;
        const outcome: ReadState<ImageGroup[]> = {
          tag: "failed",
          value: value.list.value,
          cause: failed(error, () => {
            if (
              !closed && !signal.aborted && value.list.tag === "failed" &&
              outcome.tag === "failed" && value.list.cause === outcome.cause
            ) {
              void load(members, false, inputs);
            }
          }),
        };
        publish({ list: outcome });
      } finally {
        if (!signal.aborted) {
          inflight = undefined;
          const needsRefresh = refreshAgain && value.list.tag !== "failed";
          refreshAgain = false;
          if (needsRefresh) void load();
        }
      }
    };
    const pending = Promise.withResolvers<void>();
    inflight = pending.promise;
    publish({ list: { tag: "loading", value: value.list.value } });
    void run().then(pending.resolve, pending.reject);
    return pending.promise;
  }
  async function older(id: string, retry?: Input) {
    const group = rows().find((g) =>
        g.id === id && g.paging?.tag !== "loading"
      ),
      before = group?.next;
    if (!group || closed || (!before && !retry)) return;
    const signal = scope.signal;
    const input = retry ?? query([{ id, before }]);
    replaceGroups(
      rows().map((g) => g.id === id ? { ...g, paging: { tag: "loading" } } : g),
    );
    try {
      const [page] = await readPage(input, signal);
      if (!signal.aborted) {
        replaceGroups(
          rows().map((g) =>
            g.id === id
              ? page
                ? {
                  ...g,
                  ...page,
                  next: page.next,
                  paging: undefined,
                  items: [
                    ...g.items,
                    ...page.items.filter((item) =>
                      !g.items.some((old) => sameImage(old, item))
                    ),
                  ],
                }
                : { ...g, paging: undefined }
              : g
          ),
        );
      }
    } catch (error) {
      if (!signal.aborted) {
        const paging: ImageGroup["paging"] = {
          tag: "failed",
          cause: failed(error, () => {
            if (
              !signal.aborted &&
              rows().find((g) => g.id === id)?.paging === paging
            ) {
              void older(id, input);
            }
          }),
        };
        replaceGroups(
          rows().map((g) => g.id === id ? { ...g, paging } : g),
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
      if (next.length === 0 && value.list.tag === "loading") {
        clearFollowUp();
        followUpAttempt = 0;
        replaceGroups([], { tag: "empty", value: [] });
        return;
      }
      if (!value.list.value) return;
      replaceGroups(
        rows().flatMap((g) => {
          const m = next.find((m) => m.id === g.id);
          return m ? [{ ...g, ...m }] : [];
        }),
      );
    },
    source(source: ImageSource) {
      if (source !== value.source) {
        publish({ source });
        return load(members, true);
      }
    },
    filter(filter: string) {
      if (filter !== value.filter) {
        const changed = filter.trim() !== value.filter.trim();
        publish({ filter });
        if (changed) return load(members, true);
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
      const group = rows().find((g) => g.id === current.group.id);
      if (
        delta === 1 && group?.next &&
        sameImage(group.items.at(-1)!, current.item)
      ) {
        const loaded = group.items.length;
        await older(group.id);
        if (
          (rows().find((g) => g.id === group.id)?.items.length ?? 0) <=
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
            const updated = rows().find((g) => g.id === previous.id)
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
      clearFollowUp();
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
