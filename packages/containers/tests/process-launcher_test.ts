// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import type { PipeInput } from "@otk/contract";
import {
  encodeInitFrame,
  processLauncher,
  processSignaller,
} from "../process-launcher.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

Deno.test("the contained signaller refuses bad arguments before calling killpg", async function signallerInput() {
  for (
    const args of [
      ["0", "TERM"],
      ["-2", "TERM"],
      ["xy", "TERM"],
      ["2", "STOP"],
      ["2"],
    ]
  ) {
    const result = await new Deno.Command("python3", {
      args: ["-c", processSignaller, ...args],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 2);
  }
});

async function launch(
  input: Uint8Array,
  rest?: Uint8Array,
  env?: Record<string, string>,
) {
  const child = new Deno.Command("python3", {
    args: ["-c", processLauncher],
    env,
    stdin: "piped",
    stderr: "piped",
    stdout: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(input);
  if (rest) await writer.write(rest);
  await writer.close();
  return await child.output();
}

Deno.test("process init frame counts bytes and the launcher preserves post-frame stdin", async function launchWithPrivateInput() {
  const command = {
    env: { FIXTURE: "private 味\nvalue", EMPTY: "" },
    cwd: Deno.cwd(),
    argv: [
      "python3",
      "-c",
      "import json, os, sys; print(json.dumps([os.getcwd(), os.environ['FIXTURE'], os.environ['EMPTY'], sys.argv[1], sys.stdin.buffer.read().hex()]))",
      "$(literal)",
    ],
  };
  const frame = encodeInitFrame(command);
  const i = frame.indexOf(10);
  assertEquals(Number(decoder.decode(frame.slice(0, i))), frame.length - i - 1);
  const result = await launch(frame, new Uint8Array([0, 16, 17, 255]));
  assertEquals(result.code, 0);
  assertEquals(JSON.parse(decoder.decode(result.stdout)), [
    Deno.cwd(),
    "private 味\nvalue",
    "",
    "$(literal)",
    "001011ff",
  ]);
});

Deno.test("process init frame rejects malformed and oversized data without disclosing it", async function validatePrivateInput() {
  assertThrows(function oversize() {
    encodeInitFrame({ argv: ["cat"], env: { VALUE: "x".repeat(65537) } });
  });
  assertThrows(function invalidEnvironmentName() {
    encodeInitFrame({ argv: ["cat"], env: { "BAD=NAME": "sentinel" } });
  });
  for (const name of ["", "BAD=NAME", "BAD\0NAME"]) {
    assertThrows(function invalidUnsetName() {
      encodeInitFrame({ argv: ["cat"], unset: ["GOOD", name] });
    });
  }
  for (
    const data of [
      "01\nx",
      "65537\n",
      "9999999\n",
      "8\n{}",
      "8\nsentinel",
      '10\n{"env":{}}',
      '28\n{"argv":[],"env":"sentinel"}',
    ]
  ) {
    const result = await launch(encoder.encode(data));
    assertEquals(result.code, 124);
    assertEquals(decoder.decode(result.stdout), "");
    assertEquals(
      decoder.decode(result.stderr),
      "Cannot initialize the container process.\n",
    );
  }
});

Deno.test("launcher removes unset names from the inherited environment before applying env", async function launchWithoutInherited() {
  const inherited = { OTK_KEPT: "inherited", OTK_GONE: "inherited" };
  async function seen(input: Pick<PipeInput, "env" | "unset">) {
    const result = await launch(
      encodeInitFrame({
        ...input,
        argv: [
          "python3",
          "-c",
          "import json, os; print(json.dumps({k: os.environ[k] for k in ('OTK_KEPT', 'OTK_GONE') if k in os.environ}))",
        ],
      }),
      undefined,
      inherited,
    );
    assertEquals(result.code, 0, decoder.decode(result.stderr));
    return JSON.parse(decoder.decode(result.stdout));
  }
  assertEquals(await seen({}), inherited);
  assertEquals(await seen({ unset: [] }), inherited);
  assertEquals(await seen({ unset: ["OTK_GONE", "OTK_ABSENT"] }), {
    OTK_KEPT: "inherited",
  });
  assertEquals(
    await seen({ unset: ["OTK_GONE"], env: { OTK_GONE: "input" } }),
    { OTK_KEPT: "inherited", OTK_GONE: "input" },
  );
});

Deno.test("launcher validates unset names itself", async function validateUnset() {
  for (const unset of ["NAME", [""], ["BAD=NAME"], ["BAD\0NAME"], [1], null]) {
    const body = JSON.stringify({ argv: ["true"], env: {}, unset });
    const result = await launch(encoder.encode(`${body.length}\n${body}`));
    assertEquals(result.code, 124);
    assertEquals(
      decoder.decode(result.stderr),
      "Cannot initialize the container process.\n",
    );
  }
});

Deno.test("launcher isolates the group only when it is not already the leader", async function verifyGroupIsolation() {
  const fixture = `
scope = {'__name__': 'fixture'}
exec(sys.argv[1], scope)
os = scope['os']
os.getpid = lambda: 89
with patch.object(os, 'getpgid', return_value=89), patch.object(os, 'setpgid') as set_group:
    assert scope['isolate_group']() == 89
    set_group.assert_not_called()
with patch.object(os, 'getpgid', side_effect=[88, 89]), patch.object(os, 'setpgid') as set_group:
    assert scope['isolate_group']() == 89
    set_group.assert_called_once_with(0, 0)
with patch.object(os, 'getpgid', return_value=88), patch.object(os, 'setpgid') as set_group:
    scope['decode_frame'] = lambda _: ({}, '/', ['true'])
    assert scope['launch']() == 125
    set_group.assert_called_once_with(0, 0)
`;
  const result = await new Deno.Command("python3", {
    args: [
      "-c",
      `import sys\nfrom unittest.mock import patch\n${fixture}`,
      processLauncher,
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(result.code, 0, decoder.decode(result.stderr));
  assertEquals(
    decoder.decode(result.stderr),
    "Cannot isolate the container process.\n",
  );
});
