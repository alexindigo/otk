// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  mergeGitConfig,
  renderGitConfigEnv,
  validateGitConfig,
} from "../git-config.ts";
import { validateContainerTemplate } from "../template.ts";
import { SHIPPED_TEMPLATE } from "../templates.ts";

Deno.test("templates accept a Git config table with dotted Git keys", () => {
  assertEquals(
    validateContainerTemplate({
      ...SHIPPED_TEMPLATE,
      git_config: { "gpg.ssh.program": "", "remote.MyRemote.url": "a=b" },
    }, SHIPPED_TEMPLATE.name),
    {
      ...validateContainerTemplate(SHIPPED_TEMPLATE, SHIPPED_TEMPLATE.name),
      git_config: { "gpg.ssh.program": "", "remote.MyRemote.url": "a=b" },
    },
  );
});

Deno.test("mergeGitConfig preserves defaults and applies Git's case rules to overrides and removals", () => {
  const home = "/home/user";
  assertEquals(mergeGitConfig(home), {
    "core.sshcommand": `${home}/.local/bin/git-ssh-auth`,
    "gpg.format": "ssh",
    "gpg.ssh.program": `${home}/.local/bin/git-ssh-sign`,
    "gpg.ssh.defaultkeycommand":
      `${home}/.local/bin/git-ssh-sign --default-key`,
  });
  assertEquals(
    mergeGitConfig(
      home,
      validateGitConfig({
        "Core.SSHCommand": "/usr/bin/ssh -4",
        "GPG.SSH.PROGRAM": "keep subsection case",
        "GPG.ssh.PROGRAM": "/custom",
        "gpg.ssh.defaultKeyCommand": "",
        "remote.Fixture.url": "https://example.test?key=value",
        "user.name": "",
      }),
    ),
    {
      "core.sshcommand": "/usr/bin/ssh -4",
      "gpg.format": "ssh",
      "gpg.ssh.program": "/custom",
      "gpg.SSH.program": "keep subsection case",
      "remote.Fixture.url": "https://example.test?key=value",
    },
  );
  assertEquals(
    mergeGitConfig("/home/with space")["gpg.ssh.defaultkeycommand"],
    "'/home/with space/.local/bin/git-ssh-sign' --default-key",
  );
  assertEquals(
    mergeGitConfig("/home/with space")["core.sshcommand"],
    "'/home/with space/.local/bin/git-ssh-auth'",
  );
  assertEquals(
    mergeGitConfig(home, validateGitConfig({ "Core.SSHCommand": "" }))[
      "core.sshcommand"
    ],
    undefined,
  );
});

Deno.test("renderGitConfigEnv is deterministic and counts from zero", () => {
  assertEquals(renderGitConfigEnv({}), ["GIT_CONFIG_COUNT=0"]);
  assertEquals(
    renderGitConfigEnv({ "user.name": "A=B", "gpg.format": "ssh" }),
    [
      "GIT_CONFIG_COUNT=2",
      "GIT_CONFIG_KEY_0=gpg.format",
      "GIT_CONFIG_VALUE_0=ssh",
      "GIT_CONFIG_KEY_1=user.name",
      "GIT_CONFIG_VALUE_1=A=B",
    ],
  );
});

Deno.test("templates reject Git config keys, values and raw environment conflicts", () => {
  for (
    const git_config of [
      [],
      { invalid: "x" },
      { "gpg.1format": "x" },
      { "gpg.form_at": "x" },
      { "gpg.ssh\n.program": "x" },
      { "gpg.format": true },
      { "gpg.format": "ssh\nopenpgp" },
      { "gpg.format": "ssh\r" },
      { "gpg.format": "ssh\0" },
      { "GPG.Format": "ssh", "gpg.format": "openpgp" },
    ]
  ) {
    assertThrows(
      () =>
        validateContainerTemplate(
          { ...SHIPPED_TEMPLATE, git_config },
          SHIPPED_TEMPLATE.name,
        ),
      Error,
      "git_config",
    );
  }
  for (
    const key of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_GLOBAL"]
  ) {
    assertThrows(
      () =>
        validateContainerTemplate(
          { ...SHIPPED_TEMPLATE, env: [`${key}=x`] },
          SHIPPED_TEMPLATE.name,
        ),
      Error,
      `env: ${key} is reserved; use git_config`,
    );
  }
});
