// SPDX-License-Identifier: LGPL-3.0-only
export type ScalarMeterVariant = "context" | "usage" | "quota";

export function scalarMeterClass(variant: ScalarMeterVariant): string {
  switch (variant) {
    case "context":
      return "otk-context-bar";
    case "usage":
      return "otk-usage-context-bar";
    case "quota":
      return "otk-quota-bar";
  }
}
