// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { RagError } from "@otk/rag-contract";

type Guard = (value: unknown) => boolean;

function text(max: number): Guard {
  return (value) =>
    typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function integer(min: number, max = Number.MAX_SAFE_INTEGER): Guard {
  return (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= min &&
    value <= max;
}

function oneOf(...values: readonly string[]): Guard {
  return (value) => typeof value === "string" && values.includes(value);
}

const layer = oneOf("conversation", "reasoning", "command", "change");
const anchor = text(512);
const pathname = text(4000);
const page = integer(1);
const schemas = {
  read_session: {
    required: "session_id",
    fields: {
      session_id: anchor,
      around: anchor,
      account: oneOf("dev", "ops"),
      before: integer(0, 100),
      page,
      layers: (value: unknown) =>
        Array.isArray(value) && value.length > 0 && value.length <= 4 &&
        value.every(layer),
    },
  },
  read_note: {
    required: "path",
    fields: {
      path: pathname,
      around: anchor,
      scope: oneOf("section", "document"),
      page,
    },
  },
  read_addition: {
    required: "id",
    fields: { id: anchor, page },
  },
  read_maintenance: {
    required: "path",
    fields: { path: pathname, around: anchor, page },
  },
} satisfies Record<string, { required: string; fields: Record<string, Guard> }>;

type Tool = keyof typeof schemas;
type Argument = string | number | readonly string[];
export type ReaderCall = {
  tool: Tool;
  args: Readonly<Record<string, Argument>>;
};

function invalidReference(): never {
  throw new RagError("invalid", "Invalid or unsupported reader reference.");
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readerCall(value: unknown): ReaderCall {
  if (
    !object(value) || Object.keys(value).length !== 2 ||
    typeof value.tool !== "string" || !Object.hasOwn(schemas, value.tool) ||
    !object(value.args)
  ) invalidReference();
  const tool = value.tool as Tool;
  const schema = schemas[tool];
  const fields: Readonly<Record<string, Guard>> = schema.fields;
  const args: Record<string, Argument> = {};
  if (!Object.hasOwn(value.args, schema.required)) invalidReference();
  for (const [key, arg] of Object.entries(value.args)) {
    if (!Object.hasOwn(fields, key) || !fields[key](arg)) invalidReference();
    args[key] = arg as Argument;
  }
  return { tool, args };
}

export function encodeReaderRef(value: unknown): string {
  const call = readerCall(value);
  const bytes = new TextEncoder().encode(
    JSON.stringify({ adapter: "agora", call }),
  );
  return `v1:${bytes.toBase64({ alphabet: "base64url", omitPadding: true })}`;
}

export function decodeReaderRef(ref: string): ReaderCall {
  if (
    typeof ref !== "string" || ref.length > 40_000 || !/^v1:[\w-]+$/.test(ref)
  ) {
    invalidReference();
  }
  try {
    const bytes = Uint8Array.fromBase64(ref.slice(3), {
      alphabet: "base64url",
    });
    const value: unknown = parseJson(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (
      !object(value) || Object.keys(value).length !== 2 ||
      value.adapter !== "agora"
    ) {
      invalidReference();
    }
    return readerCall(value.call);
  } catch {
    invalidReference();
  }
}
