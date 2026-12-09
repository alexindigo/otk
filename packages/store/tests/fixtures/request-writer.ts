// SPDX-License-Identifier: LGPL-3.0-only
import {
  type RequestWriteCommands,
  requestWriteRegistry,
} from "../../features/request-commands.ts";
import { Requests, requestsMigrations } from "../../features/requests.ts";
import { runWriterWorker } from "../../writer-runner.ts";

runWriterWorker<RequestWriteCommands>({
  migrations: [requestsMigrations, {
    feature: "request_command_test",
    migrations: [{
      version: 1,
      // Fail the second insert, after requests.admit inserted the window.
      sql: `CREATE TRIGGER reject_receipt BEFORE INSERT ON request_receipts
        WHEN NEW.intent_key = 'force-insert-failure'
        BEGIN SELECT RAISE(ABORT, 'test receipt insert failed'); END`,
    }],
  }],
  registry(db) {
    return requestWriteRegistry(new Requests(db));
  },
});
