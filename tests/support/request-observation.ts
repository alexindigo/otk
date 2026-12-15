// SPDX-License-Identifier: LGPL-3.0-only
import { emptyContent, reduce } from "@otk/client";
import type { RequestsReport, SessionID } from "@otk/contract";
import { createReportBridge } from "../../core/reports/bridge.ts";
import { testPublication } from "./transcript-publication.ts";

/** Observe request reports through host admission and the normal client reducer. */
export function observeRequestProjection(id: SessionID, directory: string) {
  let content = emptyContent();
  const publication = testPublication(
    undefined,
    function project(_session, op) {
      content = reduce(content, op);
    },
  );
  const bridge = createReportBridge({
    publication,
    now: () => 0,
    startGeneration: () => 1,
    diagnostic: function rejectUnexpectedDiagnostic(value) {
      throw new Error(value.message);
    },
    declaredMembers: () => ["permissions.list", "questions.list", "forms.list"],
    sink: {
      connection() {},
      indexReset() {},
      indexUpsert() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
    },
  });
  const { stream } = bridge.open({});
  bridge.status({ state: "connected" });
  bridge.sessions({
    stream,
    upsert: [{ id, workspace: { kind: "directory", path: directory } }],
  });
  return {
    stream,
    accept(report: RequestsReport) {
      bridge.requests(report);
    },
    get content() {
      return content;
    },
    close() {
      bridge.close({ stream });
    },
  };
}
