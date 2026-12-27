// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { launchSshProgram, legacySigningEnvironment } from "../signing.ts";

Deno.test("launchSshProgram targets /usr/local/bin/ssh", () => {
  assertEquals(launchSshProgram, "/usr/local/bin/ssh");
});

Deno.test("legacy launch signing restores the original Git environment on Start", () => {
  const env = [
    "GIT_CONFIG_COUNT=1",
    "GIT_CONFIG_KEY_0=user.name",
    "GIT_CONFIG_VALUE_0=Fixture",
  ];
  assertEquals(legacySigningEnvironment(env, false), env);
  assertEquals(legacySigningEnvironment(env, true), [
    ...env.slice(1),
    "GIT_CONFIG_COUNT=6",
    "GIT_CONFIG_KEY_1=gpg.format",
    "GIT_CONFIG_VALUE_1=ssh",
    "GIT_CONFIG_KEY_2=gpg.ssh.program",
    "GIT_CONFIG_VALUE_2=/usr/local/bin/otk-git-sign",
    "GIT_CONFIG_KEY_3=commit.gpgsign",
    "GIT_CONFIG_VALUE_3=true",
    "GIT_CONFIG_KEY_4=tag.gpgsign",
    "GIT_CONFIG_VALUE_4=true",
    "GIT_CONFIG_KEY_5=gpg.ssh.defaultKeyCommand",
    "GIT_CONFIG_VALUE_5=/usr/local/bin/otk-git-sign --default-key",
  ]);
});
