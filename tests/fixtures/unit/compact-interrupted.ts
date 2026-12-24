// SPDX-License-Identifier: LGPL-3.0-only
// Args: <state> <step>. Dies at that step the way a power loss would: no cleanup.
import { compactDatabase } from "../../../tools/migrations/compact-database.ts";

const [state, step] = Deno.args;
await compactDatabase({
  state,
  apply: true,
  reached(current) {
    if (current === step) Deno.kill(Deno.pid, "SIGKILL");
  },
});
