// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 7 (2.279): a failure record this adapter stored for a busy prompt
// handoff before addendum 4 is read as the wait it was; native's own busy
// refusal and other refusals stay failure records.
import { storedDeferralCases } from "../../../tests/support/stored-deferral-cases.ts";
import { requestFailureRecord } from "../request-failure.ts";

storedDeferralCases(requestFailureRecord);
