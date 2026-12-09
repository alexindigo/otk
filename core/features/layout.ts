// SPDX-License-Identifier: LGPL-3.0-only
import {
  disclosureLayoutField,
  type IntentIdentity,
  isProjectLocation,
  isSessionTreeKind,
  type LayoutRevision,
  type Preferences,
  projectLayoutKey,
  SHELL_CHROME_FIELDS,
  treeLayoutKey,
} from "@otk/protocol";
import { HarnessError } from "@otk/harness";
import type { Prefs, StoreWrite } from "@otk/store";
import type { RpcRegistry } from "../ws/registry.ts";
import { localExecution, localWrite } from "../requests/policies.ts";
import { acknowledgedPreferenceValue } from "../storage/preference-acks.ts";
import { preferencesReceipt } from "./prefs.ts";
import type { NavigationDefault } from "./navigation-default.ts";
import { readExecution } from "../requests/policies.ts";
import { sessionID, text } from "../ws/params.ts";
import { projectPath } from "./project-scan.ts";
import {
  changedDisclosures,
  expectedLayout,
  markLayoutCommit,
  requireLayoutRevision,
} from "./layout-commits.ts";

export const parseLayoutPatch = (
  { expectedLayout: raw, ...patch }: Record<string, unknown>,
) => {
  const revision = expectedLayout(raw);
  const fields = patchFields(patch, revision);
  return { patch, revision, fields };
};

export function parseProjectDisclosure(value: Record<string, unknown>) {
  if (typeof value.collapsed !== "boolean") {
    throw new Error("Invalid project disclosure");
  }
  return {
    sidecarId: text(value, "sidecarId")!,
    directory: text(value, "directory")!,
    collapsed: value.collapsed,
    revision: expectedLayout(value.expectedLayout),
  };
}

export function parseTreeDisclosure(value: Record<string, unknown>) {
  if (!isSessionTreeKind(value.kind) || typeof value.collapsed !== "boolean") {
    throw new HarnessError("params", "Expected a session tree disclosure");
  }
  return {
    sidecarId: text(value, "sidecarId")!,
    kind: value.kind,
    id: text(value, "id")!,
    collapsed: value.collapsed,
    revision: expectedLayout(value.expectedLayout),
  };
}

export function parseProjectLocation(value: Record<string, unknown>) {
  if (!isProjectLocation(value)) throw new Error("Invalid project location");
  return value;
}

type LayoutIntent = Readonly<Pick<IntentIdentity, "clientID" | "key">>;

/** The shared owner merges, checks and persists without yielding its scope. */
export function writeLayoutPatch(
  prefs: Prefs<Preferences>,
  tx: StoreWrite,
  patch: Record<string, unknown>,
  revision: LayoutRevision | undefined,
  fields: ReturnType<typeof patchFields>,
  intent?: LayoutIntent,
): Preferences {
  const before = prefs.get().shellLayout;
  const after = { ...before, ...patch };
  if (revision) requireLayoutRevision(prefs, fields[0], revision);
  markLayoutCommit(
    prefs,
    tx,
    [...new Set([...fields, ...changedDisclosures(before, after)])],
    intent,
  );
  return prefs.set("shellLayout", after, tx);
}

function patchFields(
  patch: Record<string, unknown>,
  revision?: LayoutRevision,
) {
  const fields = [...SHELL_CHROME_FIELDS, "discoveredCollapsed" as const]
    .filter((field) => Object.hasOwn(patch, field));
  if (revision && (fields.length !== 1 || Object.keys(patch).length !== 1)) {
    throw new HarnessError("params", "Expected one guarded layout field");
  }
  return fields;
}

export function writeProjectDisclosure(
  prefs: Prefs<Preferences>,
  tx: StoreWrite,
  value: ReturnType<typeof parseProjectDisclosure>,
  intent?: LayoutIntent,
): Preferences {
  const layout = prefs.get().shellLayout;
  const field = disclosureLayoutField(value);
  requireLayoutRevision(prefs, field, value.revision);
  markLayoutCommit(prefs, tx, [field], intent);
  return prefs.set("shellLayout", {
    ...layout,
    projectCollapsed: {
      ...layout.projectCollapsed,
      [projectLayoutKey(value)]: value.collapsed,
    },
  }, tx);
}

export function writeTreeDisclosure(
  prefs: Prefs<Preferences>,
  tx: StoreWrite,
  value: ReturnType<typeof parseTreeDisclosure>,
  intent?: LayoutIntent,
): Preferences {
  const layout = prefs.get().shellLayout;
  const field = disclosureLayoutField(value);
  requireLayoutRevision(prefs, field, value.revision);
  markLayoutCommit(prefs, tx, [field], intent);
  const treeCollapsed = { ...layout.treeCollapsed };
  const key = treeLayoutKey(value);
  if (value.collapsed) treeCollapsed[key] = true;
  else delete treeCollapsed[key];
  return prefs.set("shellLayout", { ...layout, treeCollapsed }, tx);
}

export function writeProjectLocation(
  prefs: Prefs<Preferences>,
  tx: StoreWrite,
  location: ReturnType<typeof parseProjectLocation>,
): Preferences {
  const layout = prefs.get().shellLayout;
  return prefs.set("shellLayout", {
    ...layout,
    projectLocations: [
      ...(layout.projectLocations ?? []).filter((p) =>
        p.sidecarId !== location.sidecarId || p.directory !== location.directory
      ),
      ...(location.sessionID ? [location] : []),
    ],
  }, tx);
}

/** Field intents merge at the authoritative owner, never against view props. */
export function register(
  rpc: RpcRegistry,
  prefs: Prefs<Preferences>,
  navigation?: NavigationDefault,
): void {
  if (navigation) {
    rpc.register("navigation.default", {
      execution: readExecution(
        (p: { directory: string }) => ({ directory: p.directory }),
        true,
      ),
      params: (p) => ({
        directory: projectPath(text(p, "directory")!),
        preferred: sessionID(p, "preferred", true),
        ...(p.attention === true ? { attention: true } : {}),
      }),
      handler: (ctx, p) =>
        navigation.resolve(
          ctx.sessionReads,
          p,
          ctx.execution?.signal ?? ctx.request?.signal,
        ),
    });
  }
  const receipt = preferencesReceipt(prefs.options);
  rpc.register("layout.patch", {
    execution: {
      ...localExecution(() => ({ resource: "layout" }), receipt),
      durable: "layout.patch",
    },
    params: parseLayoutPatch,
    handler: (ctx, { patch, revision, fields }) =>
      ctx.execution?.localCommand
        ? acknowledgedPreferenceValue(
          ctx.execution.localCommand({
            name: "layout.patch",
            input: { params: { ...patch, expectedLayout: revision } },
          }),
          prefs.options.invalid,
        )
        : localWrite(
          ctx,
          (tx) =>
            writeLayoutPatch(
              prefs,
              tx,
              patch,
              revision,
              fields,
              ctx.execution?.key,
            ),
          receipt,
        ),
  });
  // Like locations, project disclosure is one keyed intent, not a stale map.
  rpc.register("layout.project", {
    execution: {
      ...localExecution(() => ({ resource: "layout" }), receipt),
      durable: "layout.project",
    },
    params: parseProjectDisclosure,
    handler: (ctx, { revision, ...params }) =>
      ctx.execution?.localCommand
        ? acknowledgedPreferenceValue(
          ctx.execution.localCommand({
            name: "layout.project",
            input: { params: { ...params, expectedLayout: revision } },
          }),
          prefs.options.invalid,
        )
        : localWrite(
          ctx,
          (tx) =>
            writeProjectDisclosure(
              prefs,
              tx,
              { ...params, revision },
              ctx.execution?.key,
            ),
          receipt,
        ),
  });
  rpc.register("layout.tree", {
    execution: {
      ...localExecution(() => ({ resource: "layout" }), receipt),
      durable: "layout.tree",
    },
    params: parseTreeDisclosure,
    handler: (ctx, { revision, ...params }) =>
      ctx.execution?.localCommand
        ? acknowledgedPreferenceValue(
          ctx.execution.localCommand({
            name: "layout.tree",
            input: { params: { ...params, expectedLayout: revision } },
          }),
          prefs.options.invalid,
        )
        : localWrite(
          ctx,
          (tx) =>
            writeTreeDisclosure(
              prefs,
              tx,
              { ...params, revision },
              ctx.execution?.key,
            ),
          receipt,
        ),
  });
  // A project-location intent merges at the same persisted layout owner. An old
  // browser snapshot must never replace another project's newer location.
  rpc.register("layout.location", {
    execution: {
      ...localExecution(
        (location: { directory: string }) => ({
          directory: location.directory,
          resource: "layout",
        }),
        receipt,
      ),
      durable: "layout.location",
    },
    params: parseProjectLocation,
    handler: (ctx, location) =>
      ctx.execution?.localCommand
        ? acknowledgedPreferenceValue(
          ctx.execution.localCommand({
            name: "layout.location",
            input: { params: location },
          }),
          prefs.options.invalid,
        )
        : localWrite(
          ctx,
          (tx) => writeProjectLocation(prefs, tx, location),
          receipt,
        ),
  });
}
