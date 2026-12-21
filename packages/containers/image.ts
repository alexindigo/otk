// SPDX-License-Identifier: LGPL-3.0-only
import type { PodmanRunner } from "./podman.ts";

export function createImageDriftChecker(run: PodmanRunner) {
  const containerImages = new Map<string, string>();
  const pending = new Map<string, Promise<string>>();

  async function inspectImageID(
    type: "container" | "image",
    ref: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const format = type === "container" ? "{{.Image}}" : "{{.Id}}";
    const result = await run([type, "inspect", "--format", format, ref], {
      signal,
    });
    return result.code === 0 ? result.stdout.trim() : "";
  }

  function containerImageID(id: string, signal?: AbortSignal): Promise<string> {
    const cached = containerImages.get(id);
    if (cached !== undefined) return Promise.resolve(cached);
    const existing = pending.get(id);
    if (existing) return existing;
    const inspection = inspectImageID("container", id, signal).then((image) => {
      if (image) containerImages.set(id, image);
      return image;
    }).finally(() => pending.delete(id));
    pending.set(id, inspection);
    return inspection;
  }

  async function drifted(
    containerID: string,
    image: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (image.includes("@sha256:")) return false;
    try {
      const running = await containerImageID(containerID, signal);
      if (!running) return false;
      const local = await inspectImageID("image", image, signal);
      return local !== "" && local !== running;
    } catch {
      return false;
    }
  }

  return { drifted };
}
