// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { ReadAdmission } from "../read-admission.ts";

Deno.test("spare V1 native I/O capacity admits urgency without preempting its peer", async function testSpareAdmission() {
  let preempted = false;
  const admission = new ReadAdmission(function preempt() {
    preempted = true;
  }, 2);
  const signal = new AbortController().signal;
  const optional = await admission.acquire(
    signal,
    false,
    undefined,
    "interactive",
  );
  try {
    const urgent = await admission.acquire(
      signal,
      true,
      undefined,
      "interactive",
    );
    urgent();
    assertEquals(preempted, false);
  } finally {
    optional();
  }
});

Deno.test("V1 admits foreground I/O while a history page holds the bulk lane", async function testIndependentAdmission() {
  const admission = new ReadAdmission();
  const bulk = new AbortController();
  const release = await admission.acquire(bulk.signal, true, undefined, "bulk");
  const waiting = admission.acquire(bulk.signal, true, undefined, "bulk");
  const settled = Promise.allSettled([waiting]);
  try {
    const foreground = new AbortController().signal;
    const read = await admission.acquire(
      foreground,
      true,
      undefined,
      "interactive",
    );
    read();
    bulk.abort();
    assertEquals((await settled)[0].status, "rejected");
  } finally {
    bulk.abort();
    release();
  }
});
