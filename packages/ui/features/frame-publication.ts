// SPDX-License-Identifier: LGPL-3.0-only
/** One frame lease: newer input supersedes pending input, never a terminal value. */
export function framePublication<T>(
  publish: (value: T) => void,
  request: (callback: FrameRequestCallback) => number,
  cancel: (handle: number) => void,
) {
  let frame: number | undefined;
  let latest: T;
  const clear = () => {
    if (frame !== undefined) cancel(frame);
    frame = undefined;
  };
  return {
    update(value: T, streaming: boolean) {
      if (!streaming) {
        clear();
        publish(value);
        return;
      }
      latest = value;
      frame ??= request(() => {
        frame = undefined;
        publish(latest);
      });
    },
    clear,
  };
}
