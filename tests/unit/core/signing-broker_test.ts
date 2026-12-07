// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  admitSigningCheckout,
  answerSigningRequest,
  signingProject,
} from "../../../core/features/signing-broker.ts";

Deno.test("broker admits a linked worktree only through its verified checkout and common directory", async () => {
  const mount = "/home/tester/projects";
  const worktree = `${mount}/linked`;
  const main = `${mount}/main`;
  const mounts = [mount];
  function realPath(path: string) {
    return Promise.resolve(path.replace(`${mount}/escape`, "/elsewhere"));
  }
  function observedCommon(root: string) {
    return Promise.resolve(root === worktree ? `${main}/.git` : `${root}/.git`);
  }
  function check(root: string, common: string) {
    return admitSigningCheckout({ root, common }, mounts, {
      realPath,
      observedCommon,
    });
  }
  assertEquals(await check(worktree, `${main}/.git`), {
    root: worktree,
    common: `${main}/.git`,
  });
  await assertRejects(
    () => check(worktree, `${mount}/other/.git`),
    Error,
    "Git common directory",
  );
  await assertRejects(
    () => check(`${mount}/escape`, `${main}/.git`),
    Error,
    "outside",
  );
  await assertRejects(
    () => check(`${mount}-other`, `${main}/.git`),
    Error,
    "outside",
  );
  await assertRejects(
    () => check(worktree, "/elsewhere/.git"),
    Error,
    "outside",
  );
});

Deno.test("linked checkout shares the known canonical project but conflicting evidence fails", () => {
  const checkout = { root: "/work/linked", common: "/work/main/.git" };
  assertEquals(
    signingProject(
      checkout,
      (path) => path === "/work/main" ? "main" : undefined,
    ),
    "main",
  );
  assertThrows(
    () => signingProject(checkout, (path) => path),
    Error,
    "Ambiguous",
  );
});

Deno.test("a launch that took over the compatibility path never falls through after inherit", async () => {
  const request = new Request(
    "http://otk-signing/sign?root=/work/main&common=/work/main/.git",
  );
  function realPath(path: string) {
    return Promise.resolve(path);
  }
  function common(root: string) {
    return Promise.resolve(`${root}/.git`);
  }
  const policy = {
    project() {
      return "main";
    },
    desired() {
      return undefined;
    },
    pin() {
      throw new Error("must not pin");
    },
    sign() {
      throw new Error("must not sign");
    },
  };
  function open(): Promise<string> {
    throw new Error("must not open a restricted socket");
  }
  const profile = {
    directory: { path: "/broker", async validate() {} },
    mounts: ["/work"],
    required: true,
  };
  assertEquals(
    await (await answerSigningRequest(request, profile, policy, open, {
      realPath,
      observedCommon: common,
    })).text(),
    "error\nno OTK signing key selected for /work/main\n",
  );
  assertEquals(
    await (await answerSigningRequest(
      request,
      { ...profile, required: false },
      policy,
      open,
      { realPath, observedCommon: common },
    )).text(),
    "pass\n",
  );
});
