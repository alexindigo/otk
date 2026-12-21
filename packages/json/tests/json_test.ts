// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import {
  createIncrementalJsonParser,
  parseJson,
  parseJsonIncremental,
  parseJsonRecord,
  tryParseJson,
} from "@otk/json";

Deno.test("complete JSON preserves native values and strict errors", () => {
  const complete = [
    ' \t{"a":true,"b":[false,null],"a":-1.2e3}\r\n',
    '["text",{"value":"\\u0041\\n"}]',
    "null",
    "false",
    "-0",
    "1e400",
    '"text"',
  ];
  for (const text of complete) {
    const expected: unknown = JSON.parse(text);
    assertEquals(parseJson(text), expected);
    assertEquals(tryParseJson(text), expected);
    assertEquals(parseJsonIncremental(text), {
      value: expected,
      complete: true,
    });
  }
  for (const text of ["", "{", "[] []", "01", "true!", '"\\u01"', "[1,]"]) {
    assertThrows(() => parseJson(text), SyntaxError);
    assertEquals(tryParseJson(text), undefined);
    assertEquals(parseJsonIncremental(text).complete, false);
  }
});

Deno.test("strict parsing passes native reviver results and errors through", () => {
  const value = parseJson(
    '{"offset":42,"omit":true}',
    (key, value: unknown) => {
      if (key === "offset" && typeof value === "number") return BigInt(value);
      return key === "omit" ? undefined : value;
    },
  );
  assertEquals(value, { offset: 42n });
  const failure = new Error("Invalid wire offset");
  assertStrictEquals(
    assertThrows(() =>
      parseJson("42", () => {
        throw failure;
      })
    ),
    failure,
  );
});

Deno.test("records accept objects by identity and decode only object text", () => {
  const value = { key: 1 };
  assertStrictEquals(parseJsonRecord(value), value);
  assertEquals(parseJsonRecord('{"key":1}'), value);
  assertEquals(parseJsonRecord('{"key":1'), {});
  assertEquals(parseJsonRecord('{"key":1', { partial: true }), value);
  for (const other of [[], null, undefined, 1, '"text"', "[{}]", "null"]) {
    assertEquals(parseJsonRecord(other, { partial: true }), {});
  }
});

Deno.test("unfinished containers preserve their own fields and started values", () => {
  const cases: [string, unknown][] = [
    ["", undefined],
    [" \t\r\n", undefined],
    ['{"key', {}],
    ['{"key"', {}],
    ['{"key":', {}],
    ['{"key":"', { key: "" }],
    ['{"ok":true,"unfinished', { ok: true }],
    ['{"ok":true,"unfinished":nul', { ok: true }],
    ['{"outer":[{"key":"val', { outer: [{ key: "val" }] }],
    ['[{},[],{"a":null},fal', [{}, [], { a: null }]],
    ['[true,false,null,"val', [true, false, null, "val"]],
    ['{"key":"a","key":"new', { key: "new" }],
    ['{"nested":{"unfinished":,"sibling":1', { nested: {} }],
    ['["first\t,"second"', ["first"]],
  ];
  for (const [text, expected] of cases) {
    assertEquals(parseJsonIncremental(text), {
      value: expected,
      complete: false,
    });
  }
  const keys = parseJsonRecord('{"__proto__":{"key":1},"tail":', {
    partial: true,
  });
  assertStrictEquals(Object.getPrototypeOf(keys), Object.prototype);
  assert(Object.hasOwn(keys, "__proto__"));
  assertEquals(keys["__proto__"], { key: 1 });
});

Deno.test("only complete escapes and numeric or literal prefixes are exposed", () => {
  const cases: [string, unknown][] = [
    [String.raw`"\"\\\/\b\f\n\r\t\u0041`, '"\\/\b\f\n\r\tA'],
    [String.raw`"\uD83D\uDE00\u0`, "😀"],
    [String.raw`"word\u12`, "word"],
    ['"word\\', "word"],
    [String.raw`"word\q`, "word"],
    ["tr", undefined],
    ["fal", undefined],
    ["nul", undefined],
    ["-", undefined],
    ["[1,-", [1]],
    ["-12.", -12],
    ["12.5e-", 12.5],
    ["[-1.2E+3,0.", [-1200, 0]],
  ];
  for (const [text, expected] of cases) {
    assertEquals(parseJsonIncremental(text), {
      value: expected,
      complete: false,
    });
  }
});

Deno.test("tool deltas decode as they arrive across independent buffers", () => {
  const task = createIncrementalJsonParser();
  const shell = createIncrementalJsonParser();
  const execute = createIncrementalJsonParser();
  assertEquals(task.value(), undefined);
  task.append('{"agent":"ju');
  shell.append('{"command":"git');
  execute.append('{"code":"return search({ query: \\');
  assertEquals(task.value(), { agent: "ju" });
  assertEquals(shell.value(), { command: "git" });
  assertEquals(execute.value(), { code: "return search({ query: " });
  task.append('nior","description":"Inspect');
  execute.append('"notes\\" });"}');
  shell.append(' status","description":"Check status"}');
  assertEquals(task.value(), { agent: "junior", description: "Inspect" });
  assertEquals(task.complete(), false);
  assertEquals(shell.value(), {
    command: "git status",
    description: "Check status",
  });
  assertEquals(shell.complete(), true);
  assertEquals(execute.value(), { code: 'return search({ query: "notes" });' });
  assertEquals(execute.complete(), true);
  const latest = execute.value();
  execute.append("");
  assertStrictEquals(execute.value(), latest);
  task.reset('{"agent":"senior"}');
  assertEquals(task.value(), { agent: "senior" });
  assertEquals(task.complete(), true);
  task.reset();
  assertEquals(task.value(), undefined);
  assertEquals(task.complete(), false);
});
