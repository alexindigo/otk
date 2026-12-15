// SPDX-License-Identifier: LGPL-3.0-only
import { dispatchReader } from "../../../core/digest/reader-dispatch.ts";
import type { ReaderRequest } from "../../../core/digest/reader-wire.ts";

const receive = dispatchReader({
  composition: [{
    name: "fixture-reader",
    createReader({ setup, host }) {
      return {
        async scan(input, call) {
          await host.storage.put({
            key: "cursor",
            value: input.cursor ?? "start",
          }, call);
          host.report({ cursor: "next" });
          return { cursor: "next", done: false };
        },
        async read({ member }, call) {
          if (member === "source") {
            host.sourceChanged({ reason: "fixture" });
            return;
          }
          if (member === "hang") {
            await new Promise<void>(function cancelled(resolve) {
              call.signal.addEventListener("abort", function abort() {
                host.report({ cursor: "cancelled" });
                resolve();
              }, { once: true });
              host.report({ cursor: "waiting" });
            });
            return;
          }
          return {
            generation: host.generation,
            setup,
            record: await host.storage.get({ key: "cursor" }, call),
          };
        },
        async close(_input, call) {
          await host.storage.put({ key: "closed", value: true }, call);
        },
      };
    },
  }],
  execute(priority, signal, task) {
    return task(signal, {
      priority,
      workms: 0,
      wait: function wait(value) {
        return Promise.resolve(value);
      },
      join: function join(value) {
        return Promise.resolve(value);
      },
      charge() {},
    });
  },
  post(message) {
    globalThis.postMessage(message);
  },
  log() {},
  exit() {
    globalThis.close();
  },
});
globalThis.onmessage = function onReaderRequest(
  { data }: MessageEvent<ReaderRequest>,
) {
  receive(data);
};
