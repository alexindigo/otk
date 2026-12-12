// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  containerSignIn,
  signInProgram,
  stopSignInProcess,
} from "../sign-in.ts";

Deno.test("sign-in control accepts only the exact launch token", async () => {
  const result = await new Deno.Command("python3", {
    args: [
      "-c",
      `namespace = {'__name__': 'fixture'}
exec(${JSON.stringify(signInProgram)}, namespace)
owns = namespace['owns']
assert owns(b'python3\\0-c\\0CAPTURED_CODE\\0launch\\0token\\0', 'token')
assert not owns(b'python3\\0-c\\0CAPTURED_CODE\\0launch\\0token-suffix\\0', 'token')
assert not owns(b'python3\\0-c\\0CAPTURED_CODE\\0term\\0token\\0', 'token')
assert not owns(b'claude\\0auth\\0login\\0--claudeai\\0', 'token')
`,
    ],
  }).output();
  assert(result.success, new TextDecoder().decode(result.stderr));
});

Deno.test("sign-in cleanup escalates only after TERM is delivered", async () => {
  const calls: string[] = [];
  await stopSignInProcess((action) => {
    calls.push(action);
    return Promise.resolve(action === "term" ? 0 : 3);
  }, () => {
    calls.push("grace");
    return Promise.resolve();
  });
  assertEquals(calls, ["term", "grace", "kill"]);
  calls.length = 0;
  await stopSignInProcess((action) => {
    calls.push(action);
    return Promise.resolve(3);
  });
  assertEquals(calls, ["term"]);
  await assertRejects(() => stopSignInProcess(() => Promise.resolve(125)));
});

Deno.test("sign-in lease binds arm and close to the same container and token", async () => {
  const active = new Set<ReturnType<typeof containerSignIn>>();
  const calls: string[][] = [];
  const launch = containerSignIn(
    (args) => {
      calls.push([...args]);
      return Promise.resolve({
        code: args.at(-2) === "arm" ? 0 : 3,
        stdout: "",
        stderr: "",
      });
    },
    "verified-container",
    "/home/demo",
    active,
    () => true,
  );
  await launch.arm!();
  assert(active.has(launch));
  await Promise.all([launch.close!(), launch.close!()]);
  assertEquals(active.size, 0);
  assertEquals(calls.map((args) => [args[1], args.at(-2), args.at(-1)]), [
    ["verified-container", "arm", launch.argv.at(-1)],
    ["verified-container", "term", launch.argv.at(-1)],
  ]);
  await assertRejects(() => launch.arm!());
});
