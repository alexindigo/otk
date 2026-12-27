// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { join } from "@std/path";
import { OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import { fingerprint, renderGitSigningWrapper } from "@otk/signing";
import {
  admitSigningCheckout,
  answerSigningRequest,
  chooseSigningKey,
  containerSshAuthScope,
  expandSshIdentityTokens,
  resolveBrokerSigningPolicy,
  resolveHostPublicKeyFingerprint,
  resolveHostSshTarget,
  resolveSshAuthProject,
  signingProject,
} from "../../../core/features/signing-broker.ts";

function sshStringBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

function ed25519KeyBlob(fill: number): Uint8Array {
  const type = sshStringBytes(new TextEncoder().encode("ssh-ed25519"));
  const pub = sshStringBytes(new Uint8Array(32).fill(fill));
  const out = new Uint8Array(type.length + pub.length);
  out.set(type, 0);
  out.set(pub, type.length);
  return out;
}

Deno.test("new checkouts inherit the container program, or server default for project-owned instances", () => {
  assertEquals(containerSshAuthScope({ kind: "program", id: "named" }), {
    kind: "program",
    id: "named",
  });
  assertEquals(
    containerSshAuthScope({ kind: "other", id: OTHER_CONTAINER_PROGRAM }),
    { kind: "program", id: OTHER_CONTAINER_PROGRAM },
  );
  assertEquals(containerSshAuthScope({ kind: "project", id: "project" }), {
    kind: "default",
    id: "",
  });
});

Deno.test("broker policy prefers specific project policy, then instance program policy", () => {
  const scope = { kind: "program", id: "work-program" } as const;
  const program = {
    source: scope,
    key: { holderID: "local", fingerprint: "SHA256:program" },
  };
  const project = {
    source: { kind: "project", id: "assigned" } as const,
    key: { holderID: "local", fingerprint: "SHA256:project" },
  };
  const fallback = {
    source: { kind: "default", id: "" } as const,
    key: { holderID: "local", fingerprint: "SHA256:default" },
  };
  const other = {
    source: { kind: "program", id: OTHER_CONTAINER_PROGRAM } as const,
    key: { holderID: "local", fingerprint: "SHA256:other" },
  };
  const member = {
    source: { kind: "program", id: "member-program" } as const,
    key: { holderID: "local", fingerprint: "SHA256:member" },
  };
  const policy = {
    desired(id: string) {
      if (id === "assigned") return project;
      if (id === "member") return member;
      if (id === "inherited") return fallback;
      if (id === "other-inherited") return other;
    },
    desiredScope(actual: typeof scope) {
      assertEquals(actual, scope);
      return program;
    },
  };
  assertEquals(resolveBrokerSigningPolicy("assigned", scope, policy), project);
  assertEquals(resolveBrokerSigningPolicy("member", scope, policy), member);
  assertEquals(
    resolveBrokerSigningPolicy("inherited", scope, policy),
    program,
  );
  assertEquals(
    resolveBrokerSigningPolicy("other-inherited", scope, policy),
    program,
  );
  assertEquals(
    resolveBrokerSigningPolicy("other-inherited", scope, {
      ...policy,
      desiredScope: () => fallback,
    }),
    other,
  );
  assertEquals(
    resolveBrokerSigningPolicy("inherited", undefined, policy),
    fallback,
  );
  assertEquals(
    resolveBrokerSigningPolicy("unassigned", scope, policy),
    program,
  );
  assertEquals(resolveBrokerSigningPolicy(undefined, scope, policy), program);
  assertEquals(
    resolveBrokerSigningPolicy("unassigned", undefined, policy),
    undefined,
  );
  assertEquals(
    resolveBrokerSigningPolicy(undefined, scope, { desired: policy.desired }),
    undefined,
  );
});

Deno.test("SSH destination lookup passes only a validated destination to host ssh -G", async () => {
  const commands: string[][] = [];
  const ports = {
    home: "/host/home",
    async sshConfig(args: string[]) {
      commands.push(args);
      return await Promise.resolve(
        "host aur-atmosphera\nhostname aur.archlinux.org\nuser aur\nport 2222\n" +
          "identityfile ~/.ssh/atmosphera.pub\nidentityfile /host/home/.ssh/backup\n" +
          "proxycommand ignored\n",
      );
    },
  };
  assertEquals(await resolveHostSshTarget("aur-atmosphera", ports), {
    hostname: "aur.archlinux.org",
    user: "aur",
    port: 2222,
    identityFiles: ["/host/home/.ssh/atmosphera.pub", "/host/home/.ssh/backup"],
  });
  for (
    const host of ["-G", "aur@-G", "aur@@host", "aur\nhost", "a b", "a\0b"]
  ) {
    await assertRejects(
      () => resolveHostSshTarget(host, ports),
      Error,
      "Invalid SSH destination",
    );
  }
  assertEquals(commands, [["-T", "-G", "--", "aur-atmosphera"]]);
  await assertRejects(
    () =>
      resolveHostSshTarget("aur-atmosphera", {
        ...ports,
        sshConfig: () => Promise.resolve("hostname -G\nuser aur\nport 0\n"),
      }),
    Error,
    "Invalid resolved SSH target",
  );
});

Deno.test("SSH config expands IdentityFile tokens using the explicitly requested port", async () => {
  const commands: string[][] = [];
  const target = await resolveHostSshTarget("aur@work", {
    home: "/host/home",
    localUser: "local-user",
    localUid: "1234",
    localHost: "local.example",
    sshConfig(args: string[]) {
      commands.push(args);
      const port = args.includes("-p") ? args[args.indexOf("-p") + 1] : "22";
      return Promise.resolve(
        `hostname aur.example\nuser aur\nport ${port}\n` +
          "identityfile ~/.ssh/%%-%h-%n-%p-%r-%u-%i-%k-%L-%l\n" +
          "identityfile %d/.ssh/backup\nidentityfile none\n",
      );
    },
  }, 2200);
  assertEquals(commands, [["-T", "-G", "-p", "2200", "--", "aur@work"]]);
  assertEquals(target, {
    hostname: "aur.example",
    user: "aur",
    port: 2200,
    identityFiles: [
      "/host/home/.ssh/%-aur.example-work-2200-aur-local-user-1234-work-local-local.example",
      "/host/home/.ssh/backup",
    ],
  });
});

Deno.test("SSH config rejects unsupported IdentityFile tokens and missing local host or UID inputs", async () => {
  for (const token of ["%C", "%", "${IDENTITY}", "%i", "%l", "%L"]) {
    const value = `~/.ssh/key-${token}`;
    await assertRejects(
      () =>
        resolveHostSshTarget("work", {
          home: "/host/home",
          sshConfig: () =>
            Promise.resolve(
              `hostname git.example\nuser git\nport 22\nidentityfile ${value}\n`,
            ),
        }),
      Error,
      `Unsupported SSH IdentityFile token in ${value}`,
    );
  }
});

Deno.test("IdentityFile expansion preserves a literal percent and a home-relative path without home", () => {
  const context = {
    hostname: "git.example",
    originalHost: "work",
    port: 22,
    user: "git",
  };
  assertEquals(
    expandSshIdentityTokens("~/.ssh/%%n-%k", context),
    "~/.ssh/%n-work",
  );
  assertThrows(
    () => expandSshIdentityTokens("%d/.ssh/key", context),
    Error,
    "Unsupported SSH IdentityFile token in %d/.ssh/key",
  );
});

Deno.test("SSH auth uses the admitted checkout policy or, for new projects, the instance policy", async () => {
  const a = ed25519KeyBlob(11), b = ed25519KeyBlob(22);
  const refA = { holderID: "local", fingerprint: await fingerprint(a) };
  const refB = { holderID: "local", fingerprint: await fingerprint(b) };
  const scope = { kind: "program", id: "atmosphera-dev" } as const;
  const profile = {
    directory: { path: "/broker", async validate() {} },
    mounts: ["/work"],
    scope,
  };
  const calls: unknown[] = [];
  const policy = {
    localHolderID: "local",
    project: ({ root }: { root: string }) => {
      if (root === "/work/discovered") return "discovered";
      return root === "/work/registered" ? "registered" : undefined;
    },
    desired(project: string) {
      if (project === "discovered") return undefined;
      return { source: { kind: "project" as const, id: project }, key: refA };
    },
    desiredScope(actual: typeof scope) {
      assertEquals(actual, scope);
      return { source: scope, key: { ...refA, allowed: [refA, refB] } };
    },
    pin: ({ fingerprint }: typeof refA) =>
      fingerprint === refA.fingerprint ? a : b,
    sign(ref: typeof refA, data: Uint8Array, flags: number, purpose?: string) {
      calls.push({ ref, data, flags, purpose });
      return Promise.resolve(Uint8Array.of(42));
    },
  };
  const ports = {
    hostSshDir: "/host/.ssh",
    realPath: (path: string) =>
      Promise.resolve(
        path.replace(/^\/mounted(?=\/|$)/, "/work").replace(
          "/work/symlink",
          "/outside",
        ),
      ),
    observedCommon: () => Promise.resolve(undefined),
    observedCheckout(cwd: string) {
      const root = cwd.split("/").slice(0, 3).join("/");
      return Promise.resolve(
        root === "/work" ? undefined : {
          root,
          common: root === "/work/escaped" ? "/outside/.git" : `${root}/.git`,
        },
      );
    },
    sshConfig(args: string[]) {
      const host = args.at(-1);
      const port = args.includes("-p") ? args[args.indexOf("-p") + 1] : "22";
      const file = host === "aur-atmosphera"
        ? "atmosphera.pub"
        : host === "aur@aur.archlinux.org"
        ? "a_i"
        : host === "port-specific"
        ? "custom-%p"
        : "id_ecdsa";
      return Promise.resolve(
        `hostname aur.archlinux.org\nuser aur\nport ${port}\nidentityfile /host/.ssh/${file}\n`,
      );
    },
    stat: () => Promise.resolve({ isFile: true, size: 90 }),
    readFile(path: string) {
      const key = path.endsWith("/a_i.pub")
        ? a
        : path.endsWith("/atmosphera.pub") || path.endsWith("/custom-2201.pub")
        ? b
        : undefined;
      return key
        ? Promise.resolve(
          new TextEncoder().encode(`ssh-ed25519 ${encodeBase64(key)}\n`),
        )
        : Promise.reject(new Deno.errors.NotFound());
    },
  };
  async function auth(
    cwd: string,
    host: string,
    mounts = profile.mounts,
    port?: string,
  ) {
    const query = new URLSearchParams({ cwd, host });
    if (port !== undefined) query.set("port", port);
    const response = await answerSigningRequest(
      new Request(`http://otk-signing/ssh-auth?${query}`),
      { ...profile, mounts },
      policy,
      async function open(key, sign, purpose) {
        assertEquals(purpose, "ssh-userauth");
        assertEquals(await sign(key, 0), Uint8Array.of(42));
        return "a-1234567890";
      },
      ports,
    );
    return await response.text();
  }
  function reply(key: Uint8Array, port = 22) {
    return `auth\na-1234567890\naur.archlinux.org\naur\n${port}\nssh-ed25519 ${
      encodeBase64(key)
    }\n`;
  }
  assertEquals(await auth("/work", "aur@aur.archlinux.org"), reply(a));
  assertEquals(await auth("/work/new", "aur-atmosphera"), reply(b));
  assertEquals(await auth("/work/new", "unconfigured"), reply(a));
  assertEquals(
    await auth("/work/registered/subdir", "aur@aur.archlinux.org"),
    reply(a),
  );
  assertEquals(
    await auth("/mounted/registered/subdir", "aur@aur.archlinux.org", [
      "/mounted",
    ]),
    reply(a),
  );
  assertEquals(
    await auth("/work/registered/subdir", "aur-atmosphera"),
    `error\nSSH auth key ${refB.fingerprint} for aur-atmosphera is not allowed by project registered\n`,
  );
  for (const cwd of ["/work/symlink", "/work/escaped"]) {
    assertEquals((await auth(cwd, "aur-atmosphera")).includes("outside"), true);
  }
  assertEquals(await auth("/outside", "aur-atmosphera"), reply(b));
  assertEquals(await auth("/work/discovered", "aur-atmosphera"), reply(b));
  assertEquals(
    await auth("/work", "port-specific", profile.mounts, "2201"),
    reply(b, 2201),
  );
  assertEquals(calls, [
    { ref: refA, data: a, flags: 0, purpose: "ssh-userauth" },
    { ref: refB, data: b, flags: 0, purpose: "ssh-userauth" },
    { ref: refA, data: a, flags: 0, purpose: "ssh-userauth" },
    { ref: refA, data: a, flags: 0, purpose: "ssh-userauth" },
    { ref: refA, data: a, flags: 0, purpose: "ssh-userauth" },
    { ref: refB, data: b, flags: 0, purpose: "ssh-userauth" },
    { ref: refB, data: b, flags: 0, purpose: "ssh-userauth" },
    { ref: refB, data: b, flags: 0, purpose: "ssh-userauth" },
  ]);
});

Deno.test("resolveSshAuthProject and answerSshAuth use container scope policy outside mounts without weakening mount checks", async () => {
  const scopeKey = ed25519KeyBlob(71);
  const otherProjectKey = ed25519KeyBlob(72);
  const scopeRef = {
    holderID: "local",
    fingerprint: await fingerprint(scopeKey),
  };
  const otherRef = {
    holderID: "local",
    fingerprint: await fingerprint(otherProjectKey),
  };
  const scope = { kind: "program", id: "work-container" } as const;
  const realPathCalls: string[] = [];
  const checkoutCalls: string[] = [];
  const ports = {
    hostSshDir: "/host/.ssh",
    realPath(path: string) {
      realPathCalls.push(path);
      if (path === "/work/symlink") return Promise.resolve("/outside");
      if (path.startsWith("/home/user")) {
        return Promise.reject(new Deno.errors.NotFound());
      }
      return Promise.resolve(path);
    },
    observedCommon: () => Promise.resolve(undefined),
    observedCheckout(cwd: string) {
      checkoutCalls.push(cwd);
      if (cwd === "/work/escaped") {
        return Promise.resolve({ root: cwd, common: "/outside/.git" });
      }
      return Promise.resolve({ root: "/work/repo", common: "/work/repo/.git" });
    },
    sshConfig(args: string[]) {
      const host = args.at(-1);
      const file = host === "other-project-host" ? "other.pub" : "scope.pub";
      return Promise.resolve(
        `hostname aur.archlinux.org\nuser aur\nport 22\nidentityfile /host/.ssh/${file}\n`,
      );
    },
    stat: () => Promise.resolve({ isFile: true, size: 90 }),
    readFile(path: string) {
      const key = path.endsWith("/scope.pub")
        ? scopeKey
        : path.endsWith("/other.pub")
        ? otherProjectKey
        : undefined;
      return key
        ? Promise.resolve(
          new TextEncoder().encode(`ssh-ed25519 ${encodeBase64(key)}\n`),
        )
        : Promise.reject(new Deno.errors.NotFound());
    },
  };
  const policy = {
    localHolderID: "local",
    project: ({ root }: { root: string }) =>
      root === "/work/repo" ? "other-project" : undefined,
    desired: (project: string) =>
      project === "other-project"
        ? {
          source: { kind: "project" as const, id: "other-project" },
          key: otherRef,
        }
        : undefined,
    desiredScope: (actual: typeof scope) => {
      assertEquals(actual, scope);
      return { source: scope, key: scopeRef };
    },
    pin: ({ fingerprint }: typeof scopeRef) =>
      fingerprint === scopeRef.fingerprint ? scopeKey : otherProjectKey,
    sign: () => Promise.resolve(Uint8Array.of(99)),
  };

  // Outside mounts (/home/user and container-local subdirs): returns undefined without touching host FS.
  assertEquals(
    await resolveSshAuthProject("/home/user", ["/work"], policy, ports),
    undefined,
  );
  assertEquals(
    await resolveSshAuthProject(
      "/home/user/container-only",
      ["/work"],
      policy,
      ports,
    ),
    undefined,
  );
  assertEquals(realPathCalls, []);
  assertEquals(checkoutCalls, []);

  // Unnormalized or invalid paths are rejected.
  for (
    const bad of [
      "",
      "relative/dir",
      "/work/../outside",
      "/work/./sub",
      "/work//sub",
      "/home/user/",
      "/home/user\0x",
    ]
  ) {
    await assertRejects(
      () => resolveSshAuthProject(bad, ["/work"], policy, ports),
      Error,
      "Invalid signing directory path",
    );
  }

  // Mount symlink escapes and git common-dir escapes are still rejected.
  await assertRejects(
    () => resolveSshAuthProject("/work/symlink", ["/work"], policy, ports),
    Error,
    "outside",
  );
  await assertRejects(
    () => resolveSshAuthProject("/work/escaped", ["/work"], policy, ports),
    Error,
    "outside",
  );

  // Inside a mounted repo, the repo's project policy still wins.
  assertEquals(
    await resolveSshAuthProject("/work/repo", ["/work"], policy, ports),
    "other-project",
  );

  const profile = {
    directory: { path: "/broker", async validate() {} },
    mounts: ["/work"],
    scope,
  };
  const ask = async (
    cwd: string,
    host: string,
    overrideScope: typeof scope | null = scope,
  ) =>
    await (await answerSigningRequest(
      new Request(
        `http://otk-signing/ssh-auth?${new URLSearchParams({ cwd, host })}`,
      ),
      { ...profile, scope: overrideScope ?? undefined },
      policy,
      () => Promise.resolve("a-1234567890"),
      ports,
    )).text();

  // From /home/user, container scope policy is enforced strictly; other project's key is denied.
  assertEquals(
    await ask("/home/user", "aur@aur.archlinux.org"),
    `auth\na-1234567890\naur.archlinux.org\naur\n22\nssh-ed25519 ${
      encodeBase64(scopeKey)
    }\n`,
  );
  assertEquals(
    await ask("/home/user", "other-project-host"),
    `error\nSSH auth key ${otherRef.fingerprint} for other-project-host is not allowed by program work-container\n`,
  );
  assertEquals(
    await ask("/home/user", "aur@aur.archlinux.org", null),
    "error\nno OTK signing key selected for /home/user\n",
  );
});

Deno.test("stored SSH aliases take precedence and enforce user, port and key holder", async function () {
  const key = ed25519KeyBlob(1);
  const ref = { holderID: "local", fingerprint: await fingerprint(key) };
  const scope = { kind: "program", id: "work" } as const;
  const alias = {
    alias: "aur-work",
    hostname: "configured.example",
    user: "aur",
    port: 2222,
    fingerprint: ref.fingerprint,
  };
  let allowedHolder: string | undefined = ref.holderID;
  let hostConfigCalls = 0;
  const selected: string[] = [];
  async function auth(host: string, port?: string) {
    const query = new URLSearchParams({ cwd: "/work", host });
    if (port !== undefined) query.set("port", port);
    const response = await answerSigningRequest(
      new Request(`http://otk-signing/ssh-auth?${query}`),
      {
        directory: { path: "/broker", async validate() {} },
        mounts: ["/work"],
        scope,
      },
      {
        project: () => undefined,
        desired: () => undefined,
        localHolderID: ref.holderID,
        desiredScope: () => {
          const fallback = { ...ref, fingerprint: "SHA256:other" };
          const allowed = allowedHolder
            ? [fallback, { ...ref, holderID: allowedHolder }]
            : [fallback];
          return {
            key: { ...fallback, allowed },
            source: scope,
          };
        },
        sshHost: (name: string) => name === alias.alias ? alias : undefined,
        pin: ({ fingerprint }) => {
          selected.push(fingerprint);
          return key;
        },
        sign: () => Promise.resolve(Uint8Array.of(42)),
      },
      (_key, _sign, purpose) => {
        assertEquals(purpose, "ssh-userauth");
        return Promise.resolve("socket");
      },
      {
        realPath: (path) => Promise.resolve(path),
        observedCommon: () => Promise.resolve(undefined),
        observedCheckout: () => Promise.resolve(undefined),
        sshConfig: () => {
          hostConfigCalls++;
          return Promise.resolve(
            "hostname fallback.example\nuser git\nport 22\n",
          );
        },
      },
    );
    return (await response.text()).split("\n").slice(0, 5);
  }
  for (
    const [host, port] of [
      [alias.alias, undefined],
      [`${alias.user}@${alias.alias}`, String(alias.port)],
    ] as const
  ) {
    assertEquals(await auth(host, port), [
      "auth",
      "socket",
      alias.hostname,
      alias.user,
      String(alias.port),
    ]);
  }
  assertEquals((await auth("git@aur-work")).slice(0, 2), [
    "error",
    "SSH host alias aur-work is configured for user aur, not git",
  ]);
  for (const port of ["", "0", "65536", "+22", "000022"]) {
    assertEquals((await auth(alias.alias, port)).slice(0, 2), [
      "error",
      "Invalid SSH port",
    ]);
  }
  assertEquals((await auth(alias.alias, "22")).slice(0, 2), [
    "error",
    "SSH host alias aur-work is configured for port 2222, not 22",
  ]);
  allowedHolder = undefined;
  assertEquals((await auth(alias.alias)).slice(0, 2), [
    "error",
    `Signing key ${ref.fingerprint} is not allowed by program work`,
  ]);
  allowedHolder = "peer";
  assertEquals((await auth(alias.alias)).slice(0, 2), [
    "error",
    "SSH authentication for aur-work requires an allowed local signing key",
  ]);
  assertEquals(hostConfigCalls, 0);
  assertEquals(selected, [ref.fingerprint, ref.fingerprint]);
  assertEquals(await auth("unconfigured"), [
    "auth",
    "socket",
    "fallback.example",
    "git",
    "22",
  ]);
  assertEquals(hostConfigCalls, 1);
});

Deno.test("SSH auth without a stored alias rejects a peer-held key before pinning it", async () => {
  const key = ed25519KeyBlob(1);
  const ref = { holderID: "peer", fingerprint: await fingerprint(key) };
  const scope = { kind: "program", id: "work" } as const;
  let pinCalls = 0;
  const response = await answerSigningRequest(
    new Request("http://otk-signing/ssh-auth?cwd=/work&host=git.example"),
    { directory: { path: "/broker", async validate() {} }, scope },
    {
      project: () => undefined,
      desired: () => undefined,
      desiredScope: () => ({ source: scope, key: ref }),
      localHolderID: "local",
      pin: () => {
        pinCalls++;
        return key;
      },
      sign: () => Promise.resolve(Uint8Array.of(42)),
    },
    () => Promise.resolve("a-1234567890"),
    {
      realPath: (path) => Promise.resolve(path),
      observedCommon: () => Promise.resolve(undefined),
      observedCheckout: () => Promise.resolve(undefined),
      sshConfig: () =>
        Promise.resolve("hostname git.example\nuser git\nport 22\n"),
    },
  );
  assertEquals(
    await response.text(),
    "error\nSSH authentication for git.example requires an allowed local signing key\n",
  );
  assertEquals(pinCalls, 0);
});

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

Deno.test("signing and default key requests fall back to the instance program only for admitted checkouts", async (t) => {
  const programKey = ed25519KeyBlob(11);
  const projectKey = ed25519KeyBlob(22);
  const programRef = {
    holderID: "local",
    fingerprint: await fingerprint(programKey),
  };
  const projectRef = {
    holderID: "local",
    fingerprint: await fingerprint(projectKey),
  };
  const scope = { kind: "program", id: "work-program" } as const;
  const profile = {
    directory: { path: "/broker", async validate() {} },
    mounts: ["/work"],
    scope,
  };
  const policy = {
    project({ root }: { root: string }) {
      if (root === "/work/discovered") return "discovered";
      return root === "/work/assigned" ? "assigned" : undefined;
    },
    desired(project: string) {
      if (project !== "assigned") return undefined;
      return {
        source: { kind: "project" as const, id: project },
        key: projectRef,
      };
    },
    desiredScope(actual: typeof scope) {
      assertEquals(actual, scope);
      return { source: scope, key: programRef };
    },
    pin(ref: typeof programRef) {
      if (ref.fingerprint === programRef.fingerprint) return programKey;
      if (ref.fingerprint === projectRef.fingerprint) return projectKey;
    },
    sign(ref: typeof programRef) {
      return Promise.resolve(new TextEncoder().encode(ref.fingerprint));
    },
  };
  for (const operation of ["sign", "key"]) {
    for (
      const [name, root, expected, useProfileScope] of [
        ["unregistered", "/work/new", programKey, true],
        ["discovered but unassigned", "/work/discovered", programKey, true],
        ["explicit project key", "/work/assigned", projectKey, true],
        [
          "outside the mounts",
          "/outside/repo",
          "Signing checkout is outside this instance's mounts",
          true,
        ],
        [
          "unregistered on host",
          "/work/new",
          "Unknown signing checkout",
          false,
        ],
      ] as const
    ) {
      await t.step(`${operation}: ${name}`, async () => {
        const query = new URLSearchParams({
          root,
          common: `${root}/.git`,
          fingerprint: "default",
        });
        const response = await answerSigningRequest(
          new Request(`http://otk-signing/${operation}?${query}`),
          useProfileScope ? profile : { directory: profile.directory },
          policy,
          async function open(key, sign, purpose) {
            assertEquals(operation, "sign");
            assertEquals(purpose, "sshsig");
            if (typeof expected === "string") {
              throw new Error("must not open an agent for a refused checkout");
            }
            assertEquals(key, expected);
            assertEquals(
              new TextDecoder().decode(await sign(key, 0)),
              await fingerprint(expected),
            );
            return "a-0123456789";
          },
          {
            realPath: (path) => Promise.resolve(path),
            observedCommon: (root) => Promise.resolve(`${root}/.git`),
          },
        );
        const prefix = operation === "sign" ? "sign\na-0123456789" : "key";
        assertEquals(
          await response.text(),
          typeof expected === "string"
            ? `error\n${expected}\n`
            : `${prefix}\nssh-ed25519 ${encodeBase64(expected)}\n`,
        );
      });
    }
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

Deno.test("resolveHostPublicKeyFingerprint admits only single-key ~/.ssh/*.pub regular files <= 16 KiB", async () => {
  const root = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  const hostSsh = join(root, "host-home/.ssh");
  const outside = join(root, "outside");
  const siblingSsh = join(root, "host-home/.ssh-other");
  try {
    await Deno.mkdir(join(hostSsh, "sub"), { recursive: true });
    await Deno.mkdir(outside, { recursive: true });
    await Deno.mkdir(siblingSsh, { recursive: true });

    const blobA = ed25519KeyBlob(11);
    const blobB = ed25519KeyBlob(22);
    const fpA = await fingerprint(blobA);
    const lineA = `ssh-ed25519 ${encodeBase64(blobA)} alex@host\n`;
    const lineB = `ssh-ed25519 ${encodeBase64(blobB)} second@host\n`;

    const validPub = join(hostSsh, "alexindigo.pub");
    const nestedPub = join(hostSsh, "sub/nested.pub");
    const insideLink = join(hostSsh, "alias.pub");
    const privateKey = join(hostSsh, "id_ed25519");
    const privateLink = join(hostSsh, "private-link.pub");
    const outsidePub = join(outside, "escaped.pub");
    const escapeLink = join(hostSsh, "escape.pub");
    const siblingPub = join(siblingSsh, "sibling.pub");
    const multiPub = join(hostSsh, "multi.pub");
    const invalidPub = join(hostSsh, "invalid.pub");
    const hugePub = join(hostSsh, "huge.pub");
    const dirPub = join(hostSsh, "dir.pub");

    await Deno.writeTextFile(validPub, lineA);
    await Deno.writeTextFile(nestedPub, lineA);
    await Deno.symlink(validPub, insideLink);
    await Deno.writeTextFile(privateKey, lineA);
    await Deno.symlink(privateKey, privateLink);
    await Deno.writeTextFile(outsidePub, lineA);
    await Deno.symlink(outsidePub, escapeLink);
    await Deno.writeTextFile(siblingPub, lineA);
    await Deno.writeTextFile(multiPub, `${lineA}${lineB}`);
    await Deno.writeTextFile(invalidPub, "ssh-ed25519 not-valid\n");
    await Deno.writeTextFile(
      hugePub,
      `${lineA.trimEnd()} ${"x".repeat(16 * 1024)}\n`,
    );
    await Deno.mkdir(dirPub);

    assertEquals(await resolveHostPublicKeyFingerprint(validPub, hostSsh), fpA);
    assertEquals(
      await resolveHostPublicKeyFingerprint(nestedPub, hostSsh),
      fpA,
    );
    assertEquals(
      await resolveHostPublicKeyFingerprint(insideLink, hostSsh),
      fpA,
    );

    // Rejects private keys (non-.pub), paths outside ~/.ssh/, and symlink escapes
    await assertRejects(
      () => resolveHostPublicKeyFingerprint(privateKey, hostSsh),
      Error,
      "not allowed",
    );
    await assertRejects(
      () => resolveHostPublicKeyFingerprint(privateLink, hostSsh),
      Error,
      "not allowed",
    );
    await assertRejects(
      () => resolveHostPublicKeyFingerprint("/etc/passwd", hostSsh),
      Error,
      "not allowed",
    );
    await assertRejects(
      () => resolveHostPublicKeyFingerprint(outsidePub, hostSsh),
      Error,
      "not allowed",
    );
    await assertRejects(
      () => resolveHostPublicKeyFingerprint(siblingPub, hostSsh),
      Error,
      "not allowed",
    );
    await assertRejects(
      () => resolveHostPublicKeyFingerprint("alexindigo.pub", hostSsh),
      Error,
      "not allowed",
    );
    await assertRejects(
      () => resolveHostPublicKeyFingerprint(escapeLink, hostSsh),
      Error,
      "not allowed",
    );

    // Rejects directories, > 16 KiB files, multi-key files, invalid keys, and missing files
    await assertRejects(
      () => resolveHostPublicKeyFingerprint(dirPub, hostSsh),
      Error,
      "Invalid host signing key file",
    );
    await assertRejects(
      () => resolveHostPublicKeyFingerprint(hugePub, hostSsh),
      Error,
      "Invalid host signing key file",
    );
    await assertRejects(
      () => resolveHostPublicKeyFingerprint(multiPub, hostSsh),
      Error,
      "more than one key",
    );
    await assertRejects(
      () => resolveHostPublicKeyFingerprint(invalidPub, hostSsh),
      Error,
      "Invalid host signing key",
    );
    await assertRejects(
      () =>
        resolveHostPublicKeyFingerprint(
          join(hostSsh, "missing.pub"),
          hostSsh,
        ),
      Error,
      "Cannot resolve host signing key",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("container wrapper + broker resolves missing host ~/.ssh/*.pub and enforces signing policy", async () => {
  const root = await Deno.makeTempDir({ dir: Deno.env.get("TMPDIR") });
  const containerHome = join(root, "container-home");
  const socketDir = join(containerHome, ".local/share/otk-signing");
  const hostSsh = join(root, "host-home/.ssh");
  const virtualHostSsh = join(root, "host-only-view/.ssh");
  const outside = join(root, "outside");
  const repo = join(root, "work/repo");
  const wrapperPath = join(root, "git-ssh-sign");
  const abort = new AbortController();
  let server: Deno.HttpServer<Deno.UnixAddr> | undefined;
  try {
    await Deno.mkdir(socketDir, { recursive: true });
    await Deno.mkdir(hostSsh, { recursive: true });
    await Deno.mkdir(outside, { recursive: true });
    await Deno.mkdir(repo, { recursive: true });

    const allowedBlob = ed25519KeyBlob(31);
    const deniedBlob = ed25519KeyBlob(42);
    const withdrawnBlob = ed25519KeyBlob(53);
    const allowedFp = await fingerprint(allowedBlob);
    const deniedFp = await fingerprint(deniedBlob);
    const withdrawnFp = await fingerprint(withdrawnBlob);
    const allowedLine = `ssh-ed25519 ${encodeBase64(allowedBlob)}`;
    const deniedLine = `ssh-ed25519 ${encodeBase64(deniedBlob)}`;
    const withdrawnLine = `ssh-ed25519 ${encodeBase64(withdrawnBlob)}`;

    const outsidePub = join(outside, "outside.pub");
    await Deno.writeTextFile(
      join(hostSsh, "alexindigo.pub"),
      `${allowedLine} alex@host\n`,
    );
    await Deno.writeTextFile(
      join(hostSsh, "other.pub"),
      `${deniedLine} other@host\n`,
    );
    await Deno.writeTextFile(
      join(hostSsh, "withdrawn.pub"),
      `${withdrawnLine} withdrawn@host\n`,
    );
    await Deno.writeTextFile(
      join(hostSsh, "id_ed25519"),
      `${allowedLine} private\n`,
    );
    await Deno.writeTextFile(
      join(hostSsh, "multi.pub"),
      `${allowedLine}\n${deniedLine}\n`,
    );
    await Deno.writeTextFile(outsidePub, `${allowedLine}\n`);
    await Deno.symlink(outsidePub, join(hostSsh, "escape.pub"));

    // Paths as configured in .git/config: absent inside container, resolved on host
    const allowedPub = join(virtualHostSsh, "alexindigo.pub");
    const deniedPub = join(virtualHostSsh, "other.pub");
    const withdrawnPub = join(virtualHostSsh, "withdrawn.pub");
    const privateKey = join(virtualHostSsh, "id_ed25519");
    const multiPub = join(virtualHostSsh, "multi.pub");
    const escapeLink = join(virtualHostSsh, "escape.pub");
    const missingOutsidePub = join(root, "host-only-view/outside.pub");

    await Deno.writeTextFile(
      wrapperPath,
      renderGitSigningWrapper("container"),
      { mode: 0o700 },
    );
    const git = async (...args: string[]) => {
      const out = await new Deno.Command("git", {
        args: ["-C", repo, ...args],
        env: {
          PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
          HOME: containerHome,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        clearEnv: true,
      }).output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
    };
    await git("init", "-q");
    const realRepo = await Deno.realPath(repo);
    const realCommon = await Deno.realPath(join(repo, ".git"));

    const allowedRef = { holderID: "local", fingerprint: allowedFp };
    const withdrawnRef = { holderID: "local", fingerprint: withdrawnFp };
    const policy = {
      project: (checkout: { root: string }) =>
        checkout.root === realRepo ? "repo" : undefined,
      desired: () => ({
        source: { kind: "project", id: "repo" } as const,
        key: { ...allowedRef, allowed: [allowedRef, withdrawnRef] },
      }),
      pin: (ref: { holderID: string; fingerprint: string }) =>
        ref.fingerprint === allowedFp ? allowedBlob : undefined,
      sign() {
        throw new Error("must not sign in unit test");
      },
    };
    const profile = {
      directory: { path: socketDir, async validate() {} },
      mounts: [join(root, "work")],
    };
    const seenKeyPaths: (string | null)[] = [];
    const brokerPorts = {
      realPath: (path: string) =>
        Deno.realPath(
          path === virtualHostSsh || path.startsWith(`${virtualHostSsh}/`)
            ? hostSsh + path.slice(virtualHostSsh.length)
            : path,
        ),
      observedCommon: (candidate: string) =>
        Promise.resolve(candidate === realRepo ? realCommon : undefined),
      hostSshDir: virtualHostSsh,
    };
    server = Deno.serve({
      transport: "unix",
      path: join(socketDir, "b-0123456789"),
      signal: abort.signal,
      onListen() {},
    }, function answer(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/ready") {
        seenKeyPaths.push(url.searchParams.get("keyPath"));
      }
      return answerSigningRequest(
        request,
        profile,
        policy,
        () => Promise.resolve("a-0123456789"),
        brokerPorts,
      );
    });

    const runDefaultKey = () =>
      new Deno.Command("/bin/sh", {
        args: [wrapperPath, "--default-key"],
        cwd: repo,
        env: {
          HOME: containerHome,
          PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
          TMPDIR: root,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        clearEnv: true,
      }).output();

    // Allowed host ~/.ssh/alexindigo.pub (absent in container) -> forwarded via keyPath -> succeeds
    await git("config", "user.signingKey", allowedPub);
    const ok = await runDefaultKey();
    assertEquals(ok.code, 0, new TextDecoder().decode(ok.stderr));
    assertEquals(new TextDecoder().decode(ok.stdout), `key::${allowedLine}\n`);
    assertEquals(seenKeyPaths.at(-1), allowedPub);

    // Direct /sign request via both keyPath and fingerprint=host-path:... succeeds
    for (
      const query of [
        `keyPath=${encodeURIComponent(allowedPub)}`,
        `fingerprint=${encodeURIComponent(`host-path:${allowedPub}`)}`,
      ]
    ) {
      const signReply = await (await answerSigningRequest(
        new Request(
          `http://otk-signing/sign?root=${encodeURIComponent(repo)}&common=${
            encodeURIComponent(join(repo, ".git"))
          }&${query}`,
        ),
        profile,
        policy,
        () => Promise.resolve("a-0123456789"),
        brokerPorts,
      )).text();
      assertEquals(signReply, `sign\na-0123456789\n${allowedLine}\n`);
    }

    // Rejects conflicting fingerprint + keyPath parameters and direct /etc/passwd probe
    const conflictReply = await (await answerSigningRequest(
      new Request(
        `http://otk-signing/sign?root=${encodeURIComponent(repo)}&common=${
          encodeURIComponent(join(repo, ".git"))
        }&fingerprint=default&keyPath=${encodeURIComponent(allowedPub)}`,
      ),
      profile,
      policy,
      () => Promise.resolve("a-0123456789"),
      brokerPorts,
    )).text();
    assertEquals(conflictReply, "error\nInvalid Git signing fingerprint\n");

    const passwdReply = await (await answerSigningRequest(
      new Request(
        `http://otk-signing/sign?root=${encodeURIComponent(repo)}&common=${
          encodeURIComponent(join(repo, ".git"))
        }&keyPath=${encodeURIComponent("/etc/passwd")}`,
      ),
      profile,
      policy,
      () => Promise.resolve("a-0123456789"),
      brokerPorts,
    )).text();
    assertEquals(
      passwdReply.includes("Signing key path is not allowed"),
      true,
      passwdReply,
    );

    // Rejects key not allowed by project policy
    await git("config", "user.signingKey", deniedPub);
    const denied = await runDefaultKey();
    assertEquals(denied.code, 1);
    assertEquals(
      new TextDecoder().decode(denied.stderr).includes(
        `Signing key ${deniedFp} is not allowed by project repo`,
      ),
      true,
    );

    // Rejects withdrawn key
    await git("config", "user.signingKey", withdrawnPub);
    const withdrawn = await runDefaultKey();
    assertEquals(withdrawn.code, 1);
    assertEquals(
      new TextDecoder().decode(withdrawn.stderr).includes(
        "no longer volunteered",
      ),
      true,
    );

    // Rejects private key, path outside ~/.ssh/, symlink escape, and multi-key file through wrapper -> broker
    for (
      const [badPath, expectedError] of [
        [privateKey, "not allowed"],
        [missingOutsidePub, "not allowed"],
        [escapeLink, "not allowed"],
        [multiPub, "more than one key"],
      ] as const
    ) {
      await git("config", "user.signingKey", badPath);
      const result = await runDefaultKey();
      assertEquals(result.code, 1);
      const stderr = new TextDecoder().decode(result.stderr);
      assertEquals(
        stderr.includes(expectedError),
        true,
        `${badPath}: ${stderr}`,
      );
    }
  } finally {
    abort.abort();
    await server?.finished;
    await Deno.remove(root, { recursive: true });
  }
});
