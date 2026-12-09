// SPDX-License-Identifier: LGPL-3.0-only
export type FixtureCommands = {
  "append": { input: { label: string }; result: { label: string } };
  "append.held": { input: { label: string }; result: { label: string } };
  "append.invalid": { input: { label: string }; result: { label: string } };
  "append.overflow": { input: { label: string }; result: { label: string } };
};

export type FixtureConfig = { control: string };
