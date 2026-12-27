// SPDX-License-Identifier: LGPL-3.0-only
interface DeliveryFrame {
  t: string;
  kind?: unknown;
}
interface DeliveryRequest {
  method?: string;
  params?: Record<string, unknown>;
}

/** Which part of delivering catalog kinds a received frame is: a chunk of a
 * value, or the reply to a demand for it. Every kind counts without `kinds`. */
export function catalogDeliveryPart(
  frame: DeliveryFrame,
  request: DeliveryRequest | undefined,
  kinds?: readonly string[],
): "chunk" | "reply" | undefined {
  if (frame.t === "catalog.chunk") {
    return !kinds || kinds.includes(String(frame.kind)) ? "chunk" : undefined;
  }
  if (frame.t !== "request.result" || request?.method !== "catalogs.demand") {
    return undefined;
  }
  const demanded = request.params?.kinds;
  return !kinds ||
      Array.isArray(demanded) && demanded.some((kind) => kinds.includes(kind))
    ? "reply"
    : undefined;
}

/** Deliver one more frame right behind the last held one, so that the order of
 * arrival survives without another entry. False when nothing is held. */
export function deliverBehind(
  held: readonly { deliver(): void }[],
  deliver: () => void,
): boolean {
  const last = held.at(-1);
  if (!last) return false;
  const first = last.deliver;
  last.deliver = () => {
    first();
    deliver();
  };
  return true;
}
