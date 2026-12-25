// SPDX-License-Identifier: LGPL-3.0-only
import type {
  MessageFact,
  MessagesListInput,
  MessagesListResult,
  SessionID,
} from "@otk/contract";
import { codexSessionID as ids } from "./ids.ts";
import { turnMessages, type TurnView, turnView } from "./messages.ts";
import { TurnOrder, type TurnPage } from "./order.ts";
import { list, object, type ObjectValue, text } from "./values.ts";

/** Turns per page: one turn can hold hundreds of items. */
const pageTurns = 5;
const headerTurns = 100;

type HistoryPorts = {
  read(
    method: string,
    params: ObjectValue,
    signal: AbortSignal,
  ): Promise<unknown>;
  /** Our own thread, which has no history before its first prompt. */
  empty(thread: string): boolean;
  /** Turns followed live, oldest first: native history lags behind them. */
  followed(thread: string): readonly TurnView[];
};

/** Thread history over RPC. Reading never loads or resumes a thread. */
export class ThreadHistory {
  readonly #orders = new Map<string, TurnOrder>();

  constructor(private readonly ports: HistoryPorts) {}

  order(thread: string): TurnOrder {
    let order = this.#orders.get(thread);
    if (!order) this.#orders.set(thread, order = new TurnOrder());
    return order;
  }

  forget(thread: string) {
    this.#orders.delete(thread);
  }

  /** Count the turns that started since the last read. */
  async refresh(thread: string, signal: AbortSignal): Promise<TurnOrder> {
    const order = this.order(thread);
    if (this.ports.empty(thread)) return order;
    await order.refresh(async (cursor): Promise<TurnPage> => {
      const page = object(
        await this.ports.read("thread/turns/list", {
          threadId: thread,
          itemsView: "notLoaded",
          limit: headerTurns,
          cursor: cursor ?? null,
        }, signal),
      );
      return {
        ids: list(page?.data).flatMap((turn) => text(object(turn)?.id) ?? []),
        next: text(page?.nextCursor),
      };
    });
    return order;
  }

  /** One native page of turns, oldest first. */
  async turns(
    thread: string,
    cursor: string | undefined,
    signal: AbortSignal,
    limit = pageTurns,
  ): Promise<{ turns: TurnView[]; older?: string }> {
    if (this.ports.empty(thread)) {
      return { turns: cursor ? [] : [...this.ports.followed(thread)] };
    }
    const page = object(
      await this.ports.read("thread/turns/list", {
        threadId: thread,
        itemsView: "full",
        limit,
        cursor: cursor ?? null,
      }, signal),
    );
    const rows = list(page?.data);
    let order = this.order(thread);
    if (
      rows.some((row) =>
        order.position(text(object(row)?.id) ?? "") === undefined
      )
    ) order = await this.refresh(thread, signal);
    const followed = this.ports.followed(thread);
    const turns = rows.flatMap((row) => {
      const id = text(object(row)?.id);
      if (id === undefined) return [];
      return followed.find((turn) => turn.id === id) ??
        turnView(row, order.position(id) ?? order.append(id)) ?? [];
    });
    const running = followed.at(-1);
    if (
      running?.status === "inProgress" && !cursor && !turns.includes(running)
    ) turns.unshift(running);
    return { turns: turns.reverse(), older: text(page?.nextCursor) };
  }

  async messages(
    { id, before }: MessagesListInput,
    signal: AbortSignal,
  ): Promise<MessagesListResult> {
    const thread = ids.decode(id);
    const { turns, older } = await this.turns(thread, before, signal);
    return {
      items: turns.flatMap((turn) => turnMessages(thread, turn)),
      ...(older && { older }),
    };
  }

  /** Look back page by page for the turn that holds one message. */
  async turnOf(
    thread: string,
    messageID: string,
    signal: AbortSignal,
  ): Promise<TurnView | undefined> {
    let before: string | undefined;
    do {
      const page = await this.turns(thread, before, signal);
      const found = page.turns.find((turn) =>
        turnMessages(thread, turn).some(({ id }) => id === messageID)
      );
      if (found) return found;
      before = page.older;
    } while (before);
  }

  async find(
    id: SessionID,
    messageID: string,
    signal: AbortSignal,
  ): Promise<MessageFact | undefined> {
    const thread = ids.decode(id);
    const turn = await this.turnOf(thread, messageID, signal);
    return turn &&
      turnMessages(thread, turn).find((message) => message.id === messageID);
  }
}
