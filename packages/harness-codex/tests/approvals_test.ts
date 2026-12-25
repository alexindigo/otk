// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  answerable,
  type Approval,
  commandApproval,
  commandChoice,
  elicitationApproval,
  fileApproval,
  permissionNeeds,
  permissionsApproval,
} from "../approvals.ts";
import type { ObjectValue } from "../values.ts";

const base = { threadId: "th", turnId: "t1", itemId: "c1", startedAtMs: 5 };
const offered = ({ choices }: Approval) =>
  choices.map(({ id, kind }) => [id, kind]);
const rule = {
  acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git", "push"] },
};

Deno.test("a command approval offers exactly what Codex offers", () => {
  const approval = commandApproval({
    ...base,
    kind: "command",
    command: "/bin/bash -lc 'git push'",
    cwd: "/w",
    reason: "Publish",
    availableDecisions: ["accept", rule, "cancel"],
  });
  assertEquals(approval.request, {
    permissionKind: "command",
    title: "Run a command: Publish",
    detail: { kind: "bash", command: "git push", cwd: "/w" },
    patterns: ["git push"],
    alwaysPatterns: ["git push *"],
    toolCall: "c1",
    time: 5,
  });
  assertEquals(offered(approval), [
    ["accept", "allow_once"],
    ["rule:1", "allow_always"],
    ["cancel", "reject_once"],
  ]);
  assertEquals(approval.choices.map(({ result }) => result), [
    { decision: "accept" },
    { decision: rule },
    { decision: "cancel" },
  ]);
});

Deno.test("a session grant is neither once nor always", () => {
  assertEquals(
    commandChoice("acceptForSession", 0, false)?.kind,
    "codex.accept-session",
  );
});

Deno.test("OTK cannot answer for a person, even for an unknown kind", () => {
  for (const kind of ["humanCommand", "somethingNew"]) {
    assertEquals(
      offered(commandApproval({
        ...base,
        kind,
        command: "deploy",
        availableDecisions: ["accept", "acceptForSession", rule, "decline"],
      })),
      [["accept", "codex.accept-once"], ["decline", "reject_once"]],
    );
  }
});

Deno.test("an unknown decision is not offered, and nothing left is refused", () => {
  const approval = commandApproval({
    ...base,
    availableDecisions: ["acceptForever", { other: {} }],
  });
  assertEquals(approval.choices, []);
  assertThrows(() => answerable(approval));
});

Deno.test("a network approval names the host and both lasting answers", () => {
  const amendment = (action: string) => ({
    applyNetworkPolicyAmendment: {
      network_policy_amendment: { host: "x.org", action },
    },
  });
  const approval = commandApproval({
    ...base,
    networkApprovalContext: { host: "x.org", protocol: "https" },
    availableDecisions: ["accept", amendment("allow"), amendment("deny")],
  }, {
    kind: "bash",
    callID: "c1",
    status: "running",
    time: {},
    command: "curl",
  });
  assertEquals(approval.request.title, "Connect to x.org");
  assertEquals(approval.request.detail, { kind: "bash", command: "curl" });
  assertEquals(offered(approval), [
    ["accept", "allow_once"],
    ["network:1", "allow_always"],
    ["network:2", "reject_always"],
  ]);
});

Deno.test("extra permissions of a command are named", () => {
  assertEquals(
    commandApproval({
      ...base,
      command: "make",
      additionalPermissions: { network: { enabled: true }, fileSystem: null },
    }).request.title,
    "Run a command with network access",
  );
});

Deno.test("no part of a permission profile is hidden", () => {
  assertEquals(
    permissionNeeds({
      network: { enabled: true },
      fileSystem: {
        read: ["/a"],
        entries: [
          { access: "read", path: { type: "path", path: "/a" } },
          { access: "write", path: { type: "glob_pattern", pattern: "/b/*" } },
          { access: "read", path: { type: "special", value: { kind: "tmp" } } },
        ],
      },
      camera: { on: true },
    }),
    [
      "network access",
      "read /a",
      "write /b/*",
      'read {"kind":"tmp"}',
      'camera {"on":true}',
    ],
  );
  assertEquals(permissionNeeds({ fileSystem: { read: null, write: ["/c"] } }), [
    "write /c",
  ]);
});

Deno.test("a file change shows its patch when the item was seen", () => {
  const files = [{
    path: "/w/a",
    status: "added",
    additions: 1,
    deletions: 0,
    hunks: [],
  }];
  const approval = fileApproval({ ...base, reason: "Outside" }, {
    kind: "patch",
    callID: "c1",
    status: "running",
    time: {},
    files,
  });
  assertEquals(approval.request.detail, { kind: "edit", files });
  assertEquals(approval.request.patterns, ["/w/a"]);
  assertEquals(offered(approval), [
    ["accept", "allow_once"],
    ["acceptForSession", "codex.accept-session"],
    ["decline", "reject_once"],
    ["cancel", "reject_once"],
  ]);
  assertEquals(
    fileApproval({ ...base, grantRoot: "/srv" }).request.detail,
    { kind: "generic", summary: "Change files under /srv" },
  );
});

Deno.test("permissions are granted whole, for a turn or a session, or not", () => {
  const network = { enabled: true };
  const { choices, request } = permissionsApproval({
    ...base,
    reason: null,
    permissions: { network, fileSystem: null },
  });
  assertEquals(request.detail, { kind: "generic", summary: "network access" });
  assertEquals(choices.map(({ kind, result }) => [kind, result]), [
    ["allow_once", { permissions: { network }, scope: "turn" }],
    ["codex.accept-session", { permissions: { network }, scope: "session" }],
    ["reject_once", { permissions: {}, scope: "turn" }],
  ]);
});

const elicit = (extra: ObjectValue) =>
  elicitationApproval({
    threadId: "th",
    turnId: null,
    serverName: "files",
    mode: "form",
    message: "Proceed?",
    requestedSchema: { type: "object", properties: {} },
    _meta: null,
    ...extra,
  });

Deno.test("a tool approval can be answered, also for longer", () => {
  const approval = elicit({
    _meta: {
      codex_approval_kind: "mcp_tool_call",
      persist: ["session", "always"],
      tool_name: "write",
      tool_params: { path: "/a" },
    },
  });
  assertEquals(approval.request.patterns, ["write"]);
  assertEquals(approval.request.detail, {
    kind: "generic",
    summary: 'Proceed?\n\n{\n  "path": "/a"\n}',
  });
  assertEquals(
    approval.choices.map(({ kind, result }) => [kind, result]),
    [
      ["allow_once", { action: "accept", content: null, _meta: null }],
      ["codex.accept-session", {
        action: "accept",
        content: null,
        _meta: { persist: "session" },
      }],
      ["allow_always", {
        action: "accept",
        content: null,
        _meta: { persist: "always" },
      }],
      ["reject_once", { action: "decline", content: null, _meta: null }],
      ["reject_once", { action: "cancel", content: null, _meta: null }],
    ],
  );
});

Deno.test("a server's own question needs a person", () => {
  assertEquals(offered(elicit({}))[0], ["accept", "codex.accept-once"]);
  assertEquals(
    offered(elicit({
      _meta: {
        codex_approval_kind: "mcp_tool_call",
        codex_sensitive_action: true,
      },
    }))[0],
    ["accept", "codex.accept-once"],
  );
});

Deno.test("what OTK cannot fill in is shown and can only be declined", () => {
  const refusals = [["decline", "reject_once"], ["cancel", "reject_once"]];
  for (
    const extra of [
      { requestedSchema: { properties: { name: { type: "string" } } } },
      { mode: "url", url: "https://x.org/login", requestedSchema: undefined },
      { mode: "openai/userVerification", message: undefined, title: "Verify" },
      { _meta: { codex_requires_user_input: true } },
    ]
  ) assertEquals(offered(elicit(extra)), refusals);
});
