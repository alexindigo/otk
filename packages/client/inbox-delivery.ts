// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  INBOX_FRAGMENT_UNITS,
  isInboxBulk,
  type ServerFrame,
} from "@otk/protocol";

/** A transport cursor. Inbox itself still owns revision and view recovery. */
export class InboxReceiver {
  #parts: string[] = [];
  #credit = 0;
  #enabled = false;

  receive(packet: ServerFrame): { frame?: ServerFrame; credit?: number } {
    if (packet.t === "welcome") this.#enabled = packet.inboxFlow === true;
    if (packet.t !== "inbox.fragment") {
      if (
        packet.inboxCredit !== undefined ||
        (this.#parts.length && isInboxBulk(packet))
      ) {
        throw new TypeError("Interrupted Inbox transfer");
      }
      return { frame: packet };
    }
    const credit = packet.inboxCredit;
    if (
      !this.#enabled || !Number.isSafeInteger(credit) ||
      credit !== this.#credit + 1 || typeof packet.data !== "string" ||
      !packet.data.length || packet.data.length > INBOX_FRAGMENT_UNITS ||
      typeof packet.last !== "boolean"
    ) throw new TypeError("Invalid Inbox fragment");
    this.#credit = credit;
    this.#parts.push(packet.data);
    if (!packet.last) return { credit };
    const frame = parseJson(this.#parts.join("")) as ServerFrame;
    this.#parts = [];
    if (!frame || !isInboxBulk(frame)) {
      throw new TypeError("Invalid Inbox frame");
    }
    return { frame, credit };
  }
}
