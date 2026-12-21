// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
/** Serializable runtime schema shared by structured and text command callers. */
export interface CommandArguments {
  type:
    | "none"
    | "string"
    | "number"
    | "boolean"
    | "object"
    | "array"
    | "unknown"
    | "local";
  optional?: boolean;
  properties?: Readonly<Record<string, CommandArguments>>;
  items?: CommandArguments;
  enum?: readonly (string | number | boolean)[];
  /** An object's named string field receives the remaining text verbatim. */
  rest?: string;
}
export const noCommandArguments: CommandArguments = Object.freeze({
  type: "none",
});
export function freezeCommandArguments(
  schema: CommandArguments,
): CommandArguments {
  return Object.freeze({
    ...schema,
    ...(schema.enum ? { enum: Object.freeze([...schema.enum]) } : {}),
    ...(schema.items ? { items: freezeCommandArguments(schema.items) } : {}),
    ...(schema.properties
      ? {
        properties: Object.freeze(
          Object.fromEntries(
            Object.entries(schema.properties).map((
              [name, field],
            ) => [name, freezeCommandArguments(field)]),
          ),
        ),
      }
      : {}),
  });
}

export function validateCommandArguments(
  schema: CommandArguments,
  value: unknown,
  path = "arguments",
): void {
  const problem = commandArgumentProblem(schema, value, path);
  if (problem !== undefined) throw new Error(problem);
}

/** Discovery rejects inputs as data; only invocation and parsing throw. */
export function commandArgumentProblem(
  schema: CommandArguments,
  value: unknown,
  path = "arguments",
): string | undefined {
  if (value === undefined && (schema.optional || schema.type === "none")) {
    return;
  }
  if (schema.type === "unknown") return;
  if (schema.type === "local") {
    if (
      !value || typeof value !== "object" ||
      Object.getPrototypeOf(value) === Object.prototype
    ) return `Invalid ${path}: requires local input`;
    return;
  }
  if (schema.type === "none") {
    return "This command takes no arguments";
  }
  if (schema.enum && !schema.enum.some((option) => option === value)) {
    return `Invalid ${path}: expected ${schema.enum.join(" | ")}`;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      return `Invalid ${path}: expected array`;
    }
    if (schema.items) {
      for (let index = 0; index < value.length; index++) {
        const problem = commandArgumentProblem(
          schema.items,
          value[index],
          `${path}[${index}]`,
        );
        if (problem !== undefined) return problem;
      }
    }
    return;
  }
  if (schema.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return `Invalid ${path}: expected object`;
    }
    for (const [key, field] of Object.entries(schema.properties ?? {})) {
      const problem = commandArgumentProblem(
        field,
        (value as Record<string, unknown>)[key],
        `${path}.${key}`,
      );
      if (problem !== undefined) return problem;
    }
    return;
  }
  if (
    typeof value !== schema.type ||
    (schema.type === "number" && !Number.isFinite(value))
  ) {
    return `Invalid ${path}: expected ${schema.type}`;
  }
}

/** JSON covers structured targets; strings and rest fields preserve free text. */
export function parseCommandArguments(
  schema: CommandArguments,
  text: string,
): unknown {
  if (!text.trim()) return undefined;
  if (schema.type === "local") {
    throw new Error("This command requires local input");
  }
  let value: unknown;
  if (schema.rest) value = { [schema.rest]: text };
  else if (schema.type === "string") {
    value = text.startsWith('"') ? parseJson(text) : text;
  } else value = parseJson(text);
  validateCommandArguments(schema, value);
  return value;
}
