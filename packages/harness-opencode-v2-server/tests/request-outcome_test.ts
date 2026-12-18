// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { requestOutcome, requestPatterns } from "../classify.ts";

Deno.test("requestPatterns extracts unique non-empty strings from patterns or resources", () => {
  assertEquals(
    requestPatterns({ patterns: ["/a", " /b ", "/a", "", 42] }),
    ["/a", "/b"],
  );
  assertEquals(
    requestPatterns({ patterns: [], resources: ["/c", "/c", "/d"] }),
    ["/c", "/d"],
  );
  assertEquals(requestPatterns(undefined), []);
});

Deno.test("requestOutcome records unique permission patterns from request resources and patterns while preserving title and detail", () => {
  const fromResources = requestOutcome(
    {
      type: "permission.replied",
      created: 1000,
      data: {
        sessionID: "ses_1",
        requestID: "per_res",
        reply: "once",
        actor: "auto",
      },
    },
    "opcv2-ses_1",
    "per_res",
    {
      id: "per_res",
      action: "external_directory",
      resources: [
        "/home/user/Documents/otk/*",
        "/home/user/TemporaryFiles/otk/*",
        "/home/user/Documents/otk/*",
      ],
    },
  );
  const resPart = fromResources.parts[0];
  assertEquals(resPart.kind, "external");
  if (resPart.kind === "external") {
    assertEquals(resPart.activity?.title, "Permission once");
    assertEquals(resPart.activity?.detail, "external_directory");
    assertEquals(resPart.activity?.parameters, [
      { key: "actor", label: "actor", value: "auto" },
      { key: "outcome", label: "outcome", value: "once" },
      {
        key: "patterns",
        label: "patterns",
        value: "/home/user/Documents/otk/*, /home/user/TemporaryFiles/otk/*",
      },
      { key: "requestID", label: "requestID", value: "per_res" },
    ]);
  }

  const fromPatterns = requestOutcome(
    {
      type: "permission.replied",
      created: 2000,
      data: {
        sessionID: "ses_1",
        requestID: "per_pat",
        reply: "always",
      },
    },
    "opcv2-ses_1",
    "per_pat",
    {
      id: "per_pat",
      title: "External read",
      patterns: ["/etc/hosts", "  /opt/config  ", "/etc/hosts", ""],
    },
  );
  const patPart = fromPatterns.parts[0];
  assertEquals(patPart.kind, "external");
  if (patPart.kind === "external") {
    assertEquals(patPart.activity?.title, "Permission always");
    assertEquals(patPart.activity?.detail, "External read");
    assertEquals(
      patPart.activity?.parameters?.find((p) => p.key === "patterns"),
      { key: "patterns", label: "patterns", value: "/etc/hosts, /opt/config" },
    );
  }

  const empty = requestOutcome(
    {
      type: "permission.replied",
      created: 3000,
      data: {
        sessionID: "ses_1",
        requestID: "per_empty",
        reply: "once",
      },
    },
    "opcv2-ses_1",
    "per_empty",
    {
      id: "per_empty",
      action: "bash",
      resources: [],
    },
  );
  const emptyPart = empty.parts[0];
  assertEquals(emptyPart.kind, "external");
  if (emptyPart.kind === "external") {
    assertEquals(emptyPart.activity?.title, "Permission once");
    assertEquals(emptyPart.activity?.detail, "bash");
    assertEquals(
      emptyPart.activity?.parameters?.find((p) => p.key === "patterns"),
      undefined,
    );
  }
});
