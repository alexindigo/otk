// SPDX-License-Identifier: LGPL-3.0-only
import type { MessagesGetInput, MessagesGetResult } from "@otk/contract";
declare module "@otk/harness" {
  interface ProviderReadKinds {
    "messages.get": {
      input: MessagesGetInput;
      result: MessagesGetResult;
      chunk: string;
    };
    "opcv2.helper.progress": {
      input: { sessionID: string };
      result: import("@otk/protocol").HelperSummary;
      chunk: string;
    };
  }
}
