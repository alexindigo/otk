// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  FETCH_SLOTS,
  type FetchContext,
  type FetchDemand,
  type FetchTier,
  fetchTier,
} from "../mod.ts";

const session = { instanceID: "local", id: "session" };
const otherSession = { ...session, id: "other-session" };
const foreignSession = { ...session, instanceID: "remote" };
const current: FetchContext = { currentSession: { ...session } };

const cases: {
  name: string;
  demand: FetchDemand;
  context?: FetchContext;
  expected: FetchTier | undefined;
}[] = [
  {
    name: "1: current body before its ancestors are known",
    demand: { kind: "content", session, attention: false },
    context: { currentSession: session },
    expected: { step: 1, lane: "interactive", reservation: "current" },
  },
  {
    name: "1: current reservation wins over attention",
    demand: { kind: "content", session, attention: true },
    expected: { step: 1, lane: "interactive", reservation: "current" },
  },
  {
    name: "1a: authoritative attention without a selection",
    demand: { kind: "content", session: otherSession, attention: true },
    context: {},
    expected: { step: "1a", lane: "interactive", reservation: "attention" },
  },
  {
    name: "a non-current non-attention body never qualifies",
    demand: { kind: "content", session: otherSession, attention: false },
    expected: undefined,
  },
  {
    name: "a body without selection or attention does not qualify",
    demand: { kind: "content", session, attention: false },
    context: {},
    expected: undefined,
  },
  {
    name: "a session with the same ID on another instance is not current",
    demand: { kind: "content", session: foreignSession, attention: false },
    expected: undefined,
  },
  {
    name: "1a: a same-ID session on another instance can qualify by attention",
    demand: { kind: "content", session: foreignSession, attention: true },
    expected: { step: "1a", lane: "interactive", reservation: "attention" },
  },
];

for (const { name, demand, context = current, expected } of cases) {
  Deno.test(`fetchTier: ${name}`, () => {
    assertEquals(fetchTier(demand, context), expected);
  });
}

Deno.test("FETCH_SLOTS reserves one concurrent slot per fetch lane", () => {
  assertEquals(FETCH_SLOTS, { current: 1, attention: 1, background: 1 });
  assertEquals(Object.isFrozen(FETCH_SLOTS), true);
});
