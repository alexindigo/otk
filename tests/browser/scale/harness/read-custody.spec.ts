// SPDX-License-Identifier: LGPL-3.0-only
import type { ClientFrame } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import {
  assertReadDemand,
  requestReads,
} from "../../fixtures/request-evidence.ts";
import { forwardedScaleWire } from "../../fixtures/scale-wire.ts";

test.use({ profile: "contract-messages-pending-inventory" });
test("harness.permission-read-belongs-to-the-document-across-reload", {
  tag: ["@harness", "@scale"],
}, async ({ isolatedState: state, page }, info) => {
  const { permission } = await state.observe<{ permission: string }>();
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    target: "permission-read",
  });
  const frames = await forwardedScaleWire(page);
  const reads = (boundary = frames.length) =>
    requestReads(
      frames,
      [
        { name: "retired", start: 0, end: boundary },
        { name: "current", start: boundary, end: frames.length },
      ],
      "permission.list",
      new Set([permission]),
    );
  try {
    // An explicit transcript selection gives both documents an independent,
    // deterministic owner. Full scale covers the background Inbox acquisition.
    await page.goto(`${state.url}/#/local/${permission}`);
    await expect.poll(() => reads().map((read) => read.status)).toEqual([
      "pending",
    ]);
    const [old] = reads();
    await expect.poll(() =>
      frames.some((event) =>
        event.socket === old.socket && event.direction === "received" &&
        event.frame.t === "request.accepted" &&
        event.frame.ref?.key === old.key &&
        event.frame.ref.window === old.window
      )
    ).toBe(true);
    await page.reload();
    const newHello = () =>
      frames.findIndex((event) =>
        event.socket !== old.socket && event.direction === "sent" &&
        event.frame.t === "hello"
      );
    await expect.poll(newHello).toBeGreaterThan(old.index);
    const boundary = newHello();
    const freshSocket = frames[boundary].socket;
    await expect.poll(() =>
      reads(boundary).some((read) =>
        read.socket === freshSocket && read.status === "completed"
      )
    ).toBe(true);
    const foreignResume = frames.filter((event) => {
      const frame = event.frame as unknown as ClientFrame;
      return event.socket !== old.socket && event.direction === "sent" &&
        frame.t === "request.resume" && frame.items.some(({ ref }) =>
          ref.key === old.key && ref.window === old.window
        );
    });
    expect(foreignResume, "the new document must not resume the old read")
      .toEqual([]);
    await expect(page.locator(".otk-permission-dock")).toBeVisible();
    await expect.poll(() => reads(boundary)[0].closed)
      .toBeGreaterThan(old.index);
    const final = reads(boundary);
    assertReadDemand(final, "retired");
    assertReadDemand(final, "current", [permission]);
    expect(final).toHaveLength(2);
    expect(final[0]).toMatchObject({
      socket: old.socket,
      key: old.key,
      status: "cancelled",
      released: -1,
      result: -1,
    });
    expect(final[1]).toMatchObject({
      socket: freshSocket,
      status: "completed",
    });
    expect(final[1].key).not.toBe(old.key);
  } finally {
    await info.attach("document-read-wire", {
      body: JSON.stringify(frames),
      contentType: "application/json",
    });
  }
});
