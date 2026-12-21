// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ExternalCall, ToolCall, ToolKinds } from "@otk/protocol";
import { externalToolTarget, toolStopDetails } from "../external-tool.ts";

const base = { callID: "call", status: "completed", time: {} } as const;

function external(call: Partial<ExternalCall>): ExternalCall {
  return { ...base, tool: "external", name: "execute", summary: "", ...call };
}

Deno.test("external tool targets prefer a distinct summary and normalize plain inputs", () => {
  assertEquals(
    externalToolTarget(external({
      name: "read_file",
      summary: " File\n Projects/otk/README.md ",
      input: '{"path":"fallback"}',
    })),
    "File Projects/otk/README.md",
  );
  assertEquals(
    externalToolTarget(external({
      name: "run_command",
      summary: " run_command ",
      input: '{"path":"ignored","command":"ls -la"}',
    })),
    "ls -la",
  );
  assertEquals(
    externalToolTarget(external({ input: "first line\nsecond line" })),
    "first line",
  );
  assertEquals(
    externalToolTarget(external({ summary: "x".repeat(121) })),
    "x".repeat(117) + "...",
  );
});

Deno.test("external tool targets summarize Code Mode searches, tool calls, fetches and plain JS", () => {
  for (
    const [code, expected] of [
      [
        'const results = search({ query: "session", limit: 1 });',
        "search(session)",
      ],
      ['return search({ namespace: "sessions" });', "search(sessions)"],
      [
        'await tools.sessions.list({}); await tools.sessions.list({}); return tools.sessions["session.get"]({});',
        "tools.sessions.list, tools.sessions.session.get",
      ],
      ['return fetch("https://example.org");', "fetch https://example.org"],
      ["/* A note */\n// A second note\n\nreturn 42;", "return 42;"],
    ]
  ) {
    assertEquals(
      externalToolTarget(external({ input: JSON.stringify({ code }) })),
      expected,
    );
  }
});

Deno.test("external tool targets summarize generic MCP parameters and skip empty args", () => {
  assertEquals(
    externalToolTarget(external({
      name: "mcp_list",
      input: '{"scope":"docs","limit":5,"recursive":false,"ignored":1}',
    })),
    "scope=docs, limit=5, recursive=false",
  );
  for (const input of [undefined, " ", "{}", "{ }", "[]"]) {
    assertEquals(externalToolTarget(external({ input })), undefined);
  }
});

Deno.test("pending external tool calls surface targets from incomplete JSON", () => {
  const execute = external({
    status: "pending",
    input: '{"code":"return search({ query: \\"notes\\" });',
  });
  assertEquals(externalToolTarget(execute), "search(notes)");
  assertEquals(toolStopDetails(execute)?.input, {
    label: "Code",
    language: "javascript",
    text: 'return search({ query: "notes" });',
  });
  assertEquals(
    externalToolTarget(external({
      name: "read_file",
      status: "pending",
      input: '{"path":"README.md',
    })),
    "README.md",
  );
  assertEquals(
    externalToolTarget(external({
      status: "pending",
      input: '{"path":',
    })),
    undefined,
  );
});

Deno.test("tool stop details preserve code, pretty JSON, plain input and useful headings", () => {
  assertEquals(
    toolStopDetails(external({
      summary: "Run the probe",
      input: '{"code":"return 42;"}',
      output: "42",
    })),
    {
      id: "call",
      heading: "Run the probe",
      input: { label: "Code", language: "javascript", text: "return 42;" },
      output: { label: "Output", text: "42", truncated: false },
    },
  );
  assertEquals(
    toolStopDetails(external({ input: '{"path":"README.md"}' }))?.input,
    { label: "Input", language: "json", text: '{\n  "path": "README.md"\n}' },
  );
  assertEquals(
    toolStopDetails(external({ input: "native text" }))?.input?.text,
    "native text",
  );
  assertEquals(
    toolStopDetails(external({ input: "{}", summary: "execute" })),
    undefined,
  );
});

Deno.test("tool stop details project typed inputs and prefer the structured text result", () => {
  const cases: [
    ToolCall,
    NonNullable<ReturnType<typeof toolStopDetails>>["input"],
  ][] = [
    [
      { ...base, tool: "bash", command: " git status ", output: "" },
      { label: "Command", text: "git status", language: "bash" },
    ],
    [
      { ...base, tool: "read", path: "README.md", loaded: [] },
      { label: "Path", text: "README.md" },
    ],
    [
      { ...base, tool: "search", mode: "grep", pattern: "TODO", path: "src" },
      { label: "Query", text: "TODO in src" },
    ],
    [
      { ...base, tool: "fetch", url: "https://example.org" },
      { label: "URL", text: "https://example.org" },
    ],
    [
      { ...base, tool: "websearch", query: "example" },
      { label: "Query", text: "example" },
    ],
    [
      { ...base, tool: "task", description: "Review docs" },
      { label: "Task", text: "Review docs" },
    ],
    [
      {
        ...base,
        tool: "patch",
        files: [{
          path: "README.md",
          hunks: [],
          status: "modified",
          additions: 1,
          deletions: 0,
        }],
      },
      { label: "Paths", text: "README.md" },
    ],
    [
      {
        ...base,
        tool: "question",
        questions: [{
          text: "Continue?",
          options: [{ label: "Yes", description: "" }],
        }],
      },
      { label: "Questions", text: "Continue?\nYes" },
    ],
  ];
  for (const [call, input] of cases) {
    assertEquals(toolStopDetails(call)?.input, input, call.tool);
  }
  const file: ToolKinds["read"] = {
    ...base,
    tool: "read",
    path: "README.md",
    loaded: [],
    title: "README.md",
    output: "raw",
    outputContent: {
      kind: "file",
      text: " decoded ",
      startLine: 1,
      endLine: 1,
      truncated: false,
    },
  };
  assertEquals(toolStopDetails(file), {
    id: "call",
    input: { label: "Path", text: "README.md" },
    output: { label: "Output", text: "decoded", truncated: false },
  });
});

Deno.test("tool stop details bound preview text and carry upstream output truncation", () => {
  const detail = toolStopDetails(external({
    input: "i".repeat(4100),
    output: "x".repeat(4100),
  }));
  assertEquals(detail?.input?.text, "i".repeat(3997) + "...");
  assertEquals(detail?.output?.text, "x".repeat(4000));
  assertEquals(detail?.output?.truncated, true);
  assertEquals(
    toolStopDetails(external({ output: "cut", outputTruncated: true }))?.output,
    { label: "Output", text: "cut", truncated: true },
  );
});
