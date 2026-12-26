// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { manualEnvironment } from "../../../tests/support/manual-environment.ts";
import { createInterruptConfirmation } from "../mod.ts";

function fixture(interrupt = () => Promise.resolve()) {
  const environment = manualEnvironment({ now: 1_000 });
  const log: string[] = [];
  const confirmation = createInterruptConfirmation({
    environment,
    interrupt: () => {
      log.push("interrupt");
      return interrupt();
    },
    armed: (value) => void log.push(value ? "armed" : "disarmed"),
  });
  return { environment, log, confirmation };
}

Deno.test("the second press inside the window interrupts exactly once", async () => {
  const { environment, log, confirmation } = fixture();
  await confirmation.press();
  assertEquals(log, ["armed"]);
  environment.advance(4_999);
  await confirmation.press();
  assertEquals(log, ["armed", "disarmed", "interrupt"]);
  assertEquals(environment.clock.pending, 0);
  // The sequence is over: a third press starts a new one.
  await confirmation.press();
  assertEquals(log, ["armed", "disarmed", "interrupt", "armed"]);
});

Deno.test("the window closes by itself and a later press arms it again", async () => {
  const { environment, log, confirmation } = fixture();
  await confirmation.press();
  environment.advance(5_000);
  assertEquals(log, ["armed", "disarmed"]);
  await confirmation.press();
  assertEquals(log, ["armed", "disarmed", "armed"]);
  await confirmation.press();
  assertEquals(log.at(-1), "interrupt");
});

Deno.test("a press after a late timer arms a whole new window", async () => {
  const { environment, log, confirmation } = fixture();
  const real = environment.now;
  let late = 0;
  environment.now = () => real() + late;
  await confirmation.press();
  // The deadline passed, but the browser has not run the timer yet.
  late = 5_000;
  await confirmation.press();
  assertEquals(log, ["armed", "armed"]);
  assertEquals(environment.clock.pending, 1, "one window, one timer");
  await confirmation.press();
  assertEquals(log, ["armed", "armed", "disarmed", "interrupt"]);
});

Deno.test("reset closes the window without interrupting", async () => {
  const { environment, log, confirmation } = fixture();
  await confirmation.press();
  confirmation.reset();
  assertEquals(log, ["armed", "disarmed"]);
  assertEquals(environment.clock.pending, 0);
  await confirmation.press();
  assertEquals(log, ["armed", "disarmed", "armed"]);
});

Deno.test("dispose clears the timer and is final", async () => {
  const { environment, log, confirmation } = fixture();
  await confirmation.press();
  confirmation.dispose();
  assertEquals(environment.clock.pending, 0);
  await confirmation.press();
  assertEquals(log, ["armed"]);
  assertEquals(environment.clock.pending, 0);
});

Deno.test("a failed interrupt reaches the caller and leaves the window closed", async () => {
  const { log, confirmation } = fixture(() =>
    Promise.reject(new Error("no connection"))
  );
  await confirmation.press();
  await assertRejects(() => confirmation.press(), Error, "no connection");
  await confirmation.press();
  assertEquals(log, ["armed", "disarmed", "interrupt", "armed"]);
});
