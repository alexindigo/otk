// SPDX-License-Identifier: LGPL-3.0-only
import { createStartScope, type EventEnvelope } from "../mod.ts";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

Deno.test("start revocation fences the sink synchronously after monotonic sequences", () => {
  const envelopes: EventEnvelope[] = [];
  const scope = createStartScope((event) => envelopes.push(event));
  const seq = () => scope.sink.seq;
  expect(
    scope.sink.emit({ type: "status", state: "connected" }) === -1,
    "An unbound sink published an envelope",
  );
  const start = scope.begin();
  expect(
    scope.sink.startToken === start.startToken && seq() === 0,
    "Sink did not bind to the start",
  );
  expect(
    scope.sink.emit({ type: "status", state: "connected" }) === 1,
    "First sequence was not assigned",
  );
  expect(
    scope.sink.emit({ type: "status", state: "reconnecting" }) === 2 &&
      seq() === 2,
    "Sequence was not monotonic",
  );
  start.revoke();
  expect(start.revoked && start.signal.aborted, "Start was not revoked");
  expect(
    scope.sink.emit({ type: "status", state: "connected" }) === -1,
    "Revocation did not synchronously fence the sink",
  );
  start.revoke();
  expect(
    envelopes.length === 2 &&
      envelopes.every((entry) => entry.startToken === start.startToken),
    "Revocation leaked an envelope",
  );
});

Deno.test("listener failure is reported without consuming a sequence", () => {
  const events: EventEnvelope[] = [];
  const scope = createStartScope((entry) => {
    if (entry.event.type === "status" && entry.event.state === "unavailable") {
      throw new Error("Listener failed");
    }
    events.push(entry);
  });
  scope.begin();
  expect(
    scope.sink.emit({ type: "status", state: "unavailable" }) === -1,
    "Listener failure escaped the sink",
  );
  expect(
    scope.sink.emit({ type: "status", state: "connected" }) === 1 &&
      events[0].seq === 1,
    "Listener failure consumed a sequence",
  );
});

Deno.test("the stable sink re-binds to each start with a fresh sequence", () => {
  const envelopes: EventEnvelope[] = [];
  const scope = createStartScope((event) => envelopes.push(event));
  const { sink } = scope;
  const first = scope.begin("first");
  sink.emit({ type: "status", state: "connected" });
  sink.emit({ type: "status", state: "reconnecting" });
  let overlapping: unknown;
  try {
    scope.begin("overlap");
  } catch (error) {
    overlapping = error;
  }
  expect(overlapping, "A second start was bound before revocation");
  first.revoke();
  const second = scope.begin("second");
  expect(
    scope.current === second && sink.startToken === "second" &&
      sink.seq === 0,
    "The facade kept the revoked start",
  );
  expect(
    sink.emit({ type: "status", state: "connected" }) === 1,
    "The new start did not restart its sequence",
  );
  expect(first.signal.aborted, "Old start signal was reset");
  expect(
    envelopes.map((entry) => `${entry.startToken}:${entry.seq}`).join(",") ===
      "first:1,first:2,second:1",
    "Envelopes crossed starts",
  );
});
