// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SigningKeyRef, SigningScope } from "@otk/protocol";
import { resolveSigningPolicy } from "../../../core/features/signing-policy.ts";

Deno.test("resolveSigningPolicy pins the most specific choice without falling through named programs to Other", () => {
  const project = { kind: "project", id: "p" } as const;
  const program = { kind: "program", id: "named" } as const;
  const other = { kind: "program", id: "other" } as const;
  const fallback = { kind: "default", id: "" } as const;
  const choices = new Map<string, SigningKeyRef>();
  function read(scope: SigningScope) {
    return choices.get(`${scope.kind}/${scope.id}`);
  }
  for (const source of [fallback, other, program, project]) {
    assertEquals(
      resolveSigningPolicy(project, program.id, () => undefined),
      undefined,
    );
    choices.set(`${source.kind}/${source.id}`, {
      holderID: "local",
      fingerprint: source.id,
    });
    assertEquals(resolveSigningPolicy(project, program.id, read), {
      key: read(source === other ? fallback : source)!,
      source: source === other ? fallback : source,
    });
  }
  choices.delete("project/p");
  assertEquals(resolveSigningPolicy(project, undefined, read), {
    key: read(other)!,
    source: other,
  });
  assertEquals(resolveSigningPolicy(program, undefined, read), {
    key: read(program)!,
    source: program,
  });
  assertEquals(resolveSigningPolicy(fallback, undefined, read), {
    key: read(fallback)!,
    source: fallback,
  });
});
