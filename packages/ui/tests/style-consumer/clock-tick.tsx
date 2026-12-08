// SPDX-License-Identifier: LGPL-3.0-only
import { observeTime } from "@otk/client";
import { createSignal, onCleanup } from "solid-js";
import Clock from "../../components/Clock.tsx";

const at = Date.parse("2026-01-10T12:34:00Z");

export default function Scene() {
  const [now, setNow] = createSignal(Date.now());
  onCleanup(observeTime(1000, setNow));
  return <Clock at={at} relativeTo={now()} data-record-time="clock-tick" />;
}
