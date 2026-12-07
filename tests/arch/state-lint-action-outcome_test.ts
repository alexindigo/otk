// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

const source = (close: string, nested: string, remove: string) =>
  new Map([[
    "packages/client/shell-navigation.ts",
    `
    export function createShellNavigation(reportOperation, ready) {
      const releaseFeedback = (reason) => { reportOperation(reason); return false; };
      const releaseSession = () => { if (!ready) ${close}; return true; };
      return {
        async closeNested() { ${nested}; return true; },
        async removeServer() { if (!ready) ${remove}; return true; },
      };
    }
  `,
  ]]);

Deno.test("S21 guarded releases cannot resolve without an effect or feedback", () => {
  const findings = inspect(source(
    "return false",
    "const nothing = false; if (!nothing) return nothing",
    "return Promise.resolve(false)",
  )).filter(({ rule }) => rule === "S21");
  assertEquals(findings.map(({ operation }) => operation), [
    "releaseSession",
    "closeNested",
    "removeServer",
  ]);
  assertEquals(verdict(findings, "report"), 1);
});

Deno.test("S21 accepts the shared feedback owner and forwarded release outcomes", () => {
  const findings = inspect(source(
    'return releaseFeedback("Session unavailable")',
    "const released = await releaseSession(); if (!released) return released",
    'return releaseFeedback("The draft changed")',
  )).filter(({ rule }) => rule === "S21");
  assertEquals(findings, []);
});
