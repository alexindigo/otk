// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  admitSigningCheckout,
  answerSigningRequest,
  chooseSigningKey,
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

Deno.test("signing and default key requests both refuse a checkout with no effective key", async () => {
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
  };
  for (const operation of ["sign", "key"]) {
    const request = new Request(
      `http://otk-signing/${operation}?root=/work/main&common=/work/main/.git&fingerprint=default`,
    );
    assertEquals(
      await (await answerSigningRequest(request, profile, policy, open, {
        realPath,
        observedCommon: common,
      })).text(),
      "error\nno OTK signing key selected for /work/main\n",
    );
  }
});

Deno.test("a wrapper which does not prove requested key selection must apply template changes", async () => {
  const directory = { path: "/broker", async validate() {} };
  const port = {
    project: () => "known",
    desired() {
      throw new Error("must not resolve a key for an old wrapper");
    },
    pin() {
      throw new Error("must not pin a key for an old wrapper");
    },
    sign() {
      throw new Error("must not sign for an old wrapper");
    },
  };
  const result = await answerSigningRequest(
    new Request(
      "http://otk-signing/sign?root=/work/repo&common=/work/repo/.git",
    ),
    { directory, mounts: ["/work"] },
    port,
    function open() {
      throw new Error("must not open an agent for an old wrapper");
    },
    {
      realPath: (path) => Promise.resolve(path),
      observedCommon: (path) => Promise.resolve(`${path}/.git`),
    },
  );
  assertEquals((await result.text()).includes("Apply template changes"), true);
});

Deno.test("chooseSigningKey matches only the effective set and refuses ambiguous holders", () => {
  const a = { holderID: "local", fingerprint: "SHA256:A" };
  const b = { holderID: "remote", fingerprint: "SHA256:B" };
  const source = { kind: "program", id: "docs" } as const;
  const policy = { source, key: { ...a, allowed: [a, b] } };
  assertEquals(chooseSigningKey(policy, "default"), a);
  assertEquals(chooseSigningKey(policy, b.fingerprint), b);
  assertThrows(
    () => chooseSigningKey(policy, "SHA256:C"),
    Error,
    "Signing key SHA256:C is not allowed by program docs",
  );
  assertThrows(
    () =>
      chooseSigningKey({
        source,
        key: {
          ...a,
          allowed: [a, b, { ...b, holderID: "different" }],
        },
      }, b.fingerprint),
    Error,
    "multiple holders in program docs",
  );
});
