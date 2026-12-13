// SPDX-License-Identifier: LGPL-3.0-only
/** Plain public package consumer: no application/store/HTTP composition. */
import {
  testPublication,
  withTestReports,
} from "../support/transcript-publication.ts";
import {
  OpencodeV1Adapter,
  type OpencodeV1AdapterConfig,
} from "@otk/harness-opencode-v1";
export function catalogConsumer(
  config: Omit<OpencodeV1AdapterConfig, "report">,
  fetcher = fetch,
): OpencodeV1Adapter {
  return withTestReports(
    OpencodeV1Adapter,
    config,
    testPublication(config.messages),
    fetcher,
  );
}
