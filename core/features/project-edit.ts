// SPDX-License-Identifier: LGPL-3.0-only
import { type Harness, HarnessError } from "@otk/harness";
import {
  type ProjectEditField,
  type ProjectEditTarget,
  type ProjectPatch,
  sha256,
} from "@otk/protocol";
import type { RpcRegistry } from "../ws/registry.ts";
import { object, text } from "../ws/params.ts";
import {
  assertUncontestedRecovery,
  metadataReceipt,
  nativeEffect,
  nativeExecution,
  readExecution,
} from "../requests/policies.ts";
import { projectPath } from "./project-scan.ts";
import { receiptTarget } from "./placed-target.ts";
import { capability } from "./session-capability.ts";

const fields: readonly ProjectEditField[] = [
  "name",
  "icon",
  "color",
  "startScript",
];
const target = (value: unknown): ProjectEditTarget => {
  const p = object(value);
  return {
    directory: projectPath(text(p, "directory")!),
    projectID: text(p, "projectID")!,
  };
};
const edited = metadataReceipt("project-edited", target);
const intent = metadataReceipt("project-edit-intent", (value) => {
  const p = object(value), hashes = object(p.hashes);
  if (
    !Object.entries(hashes).every(([key, hash]) =>
      fields.includes(key as ProjectEditField) && typeof hash === "string" &&
      /^[a-f0-9]{64}$/.test(hash)
    )
  ) throw new TypeError("Invalid project edit witness");
  return {
    ...target(value),
    hashes: hashes as Partial<Record<ProjectEditField, string>>,
  };
});
export function registerProjectEdit(
  rpc: RpcRegistry,
  _harness?: Harness,
): void {
  rpc.register("project.settings", {
    legacyCapability: "projectEdit",
    execution: readExecution((p: { directory: string }) => ({
      directory: p.directory,
    })),
    params: (p) => ({ directory: projectPath(text(p, "directory")!) }),
    handler: (ctx, p) =>
      capability(ctx.placedTarget(p), "projectEdit").read(
        p.directory,
        ctx.execution?.signal,
      ),
  });
  rpc.register("project.update", {
    legacyCapability: "projectEdit",
    execution: {
      ...nativeExecution(
        (p: ProjectEditTarget) => ({
          directory: p.directory,
          resource: `project:${p.projectID}`,
        }),
        edited,
      ),
      ordering: "target",
      checkpoint: (receipt) =>
        receipt.kind === intent.kind
          ? intent.validate(receipt)
          : edited.validate(receipt),
      recover: async (ctx, record, execution) => {
        if (record.receipt_kind === edited.kind) {
          edited.restore(record);
          return { state: "complete", result: null };
        }
        if (record.receipt_kind === intent.kind) {
          // Older versions could settle a successful readback with the intent
          // witness still attached. The durable terminal state is authoritative.
          if (record.state === "succeeded") {
            return { state: "complete", result: null };
          }
          assertUncontestedRecovery(ctx, record);
          const expected = intent.restore(record);
          const current = await capability(
            receiptTarget(ctx, record),
            "projectEdit",
          ).read(
            expected.directory,
            execution.signal,
          );
          const matches = current.projectID === expected.projectID &&
            (await Promise.all(
              Object.entries(expected.hashes).map(async ([field, hash]) =>
                await sha256(current.values[field as ProjectEditField]) === hash
              ),
            )).every(Boolean);
          assertUncontestedRecovery(ctx, record);
          if (matches) {
            await execution.checkpoint(edited.kind, edited.encode(expected));
            return { state: "complete", result: null };
          }
        }
        return {
          state: "pending",
          progress: { phase: "reconciling", code: "checking-outcome" },
        };
      },
      receipt: () => undefined,
    },
    params(p) {
      const patch = object(p.patch);
      if (
        !Object.keys(patch).length ||
        !Object.entries(patch).every(([key, value]) =>
          fields.includes(key as ProjectEditField) && typeof value === "string"
        )
      ) throw new HarnessError("params", "Expected writable project fields");
      const expected = p.expected === undefined
        ? undefined
        : object(p.expected);
      if (
        expected && (
          Object.keys(expected).length !== Object.keys(patch).length ||
          !Object.keys(patch).every((field) =>
            Object.hasOwn(expected, field) &&
            typeof expected[field] === "string"
          )
        )
      ) {
        throw new HarnessError(
          "params",
          "Expected base values for each written project field",
        );
      }
      return {
        ...target(p),
        patch: patch as ProjectPatch,
        expected: expected as ProjectPatch | undefined,
      };
    },
    async handler(ctx, p) {
      // projectID is the native write witness, not the OTK policy key.
      const owner = ctx.placedTarget({ directory: p.directory }, ctx.execution);
      const port = capability(owner, "projectEdit");
      await ctx.execution?.checkpoint(
        intent.kind,
        intent.encode({
          ...target(p),
          hashes: Object.fromEntries(
            await Promise.all(
              Object.entries(p.patch).map(async (
                [key, value],
              ) => [key, await sha256(value)]),
            ),
          ),
        }),
      );
      await ctx.execution?.requireNativeReady?.(owner);
      const ready = port.prepare(
        p,
        p.patch,
        ctx.execution?.signal,
        p.expected,
      );
      const update = await (ctx.execution?.wait?.(ready) ?? ready);
      await nativeEffect(ctx, async (operation) => {
        const result = await update(operation);
        if (
          result.projectID !== p.projectID ||
          Object.entries(p.patch).some(([key, value]) =>
            result.values[key as ProjectEditField] !== value
          )
        ) {
          throw new HarnessError(
            "project.readback",
            "Project settings could not be confirmed. Reopen settings to check the native values.",
          );
        }
        return target(p);
      }, edited);
      return null;
    },
  });
}
