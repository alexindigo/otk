// SPDX-License-Identifier: LGPL-3.0-only
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import type { TestInfo } from "@playwright/test";
import {
  compareFrames,
  crop,
  type Frame,
  frameKey,
  parseIntent,
  type Rect,
  regionVerdict,
  type Registry,
  spillSignal,
  staleRegions,
  validateRegions,
} from "./regions.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
export const registry = JSON.parse(
  await readFile(join(here, "scenes.json"), "utf8"),
) as {
  schema: 1;
  height: number;
  widths: number[];
  renderer: Record<string, string>;
  scenes: string[];
  frames: Registry;
};
const frameKeys = Object.keys(registry.frames);
const paths = frameKeys.map((key) => {
  const [scene, width] = key.split("@");
  return `dark-${width}/${scene}.png`;
});
const exportOnly = process.env.OTK_VISUAL_EXPORT === "1";
const gateInput = process.env.OTK_VISUAL_INPUT;
const perCommit = process.env.OTK_VISUAL_PER_COMMIT === "1";
const candidateRoot = join(here, "baselines");
const root = process.env.OTK_TEST_RUN_ROOT;
const hash = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
type Inventory = Record<string, string>;
interface Input {
  schema: 1;
  base: string;
  candidate: string;
  tracked: string;
  map: string;
  mode: "check" | "bootstrap";
  scope?: "commit" | "merge";
  diffs?: Inventory;
  intentPath?: string | null;
  approved: Inventory;
  proposed: Inventory;
  intent: unknown;
}
type Bounds = Record<string, Rect>;

async function inventory(dir: string) {
  async function visit(parent: string): Promise<string[]> {
    const result: string[] = [];
    for (
      const entry of await readdir(join(dir, parent), { withFileTypes: true })
    ) {
      const path = join(parent, entry.name);
      if (entry.isDirectory()) result.push(...await visit(path));
      else if (entry.isFile()) result.push(path);
      else throw new Error(`Non-regular visual input: ${path}`);
    }
    return result.sort();
  }
  return await visit("").catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}
function exactKeys(keys: Iterable<string>, expected: readonly string[]) {
  return [...keys].sort().join("\0") === [...expected].sort().join("\0");
}
async function pngBytes(dir: string, path: string, digest?: string) {
  const file = join(dir, path);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) {
    throw new Error(`Invalid PNG input: ${path}`);
  }
  const bytes = await readFile(file);
  if (digest && hash(bytes) !== digest) {
    throw new Error(`PNG digest mismatch: ${path}`);
  }
  return bytes;
}
function decode(bytes: Buffer, width: number, height: number) {
  // Check IHDR before the decoder allocates the declared frame dimensions.
  if (
    bytes.length < 33 || bytes.toString("ascii", 12, 16) !== "IHDR" ||
    bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height
  ) {
    throw new Error(
      `Invalid PNG frame dimensions: expected ${width}x${height}`,
    );
  }
  return PNG.sync.read(bytes);
}
function encode(frame: Frame) {
  return PNG.sync.write(
    {
      ...frame,
      data: Buffer.from(
        frame.data.buffer,
        frame.data.byteOffset,
        frame.data.byteLength,
      ),
    } as PNG,
  );
}

export async function visualRun(
  renderer: Record<string, string>,
) {
  if (!root) throw new Error("Visual captures need the test:visual runner");
  if (exportOnly && gateInput) {
    throw new Error("Gate inputs cannot be used with export-only");
  }
  const inputBytes = gateInput ? await readFile(gateInput) : undefined;
  if (inputBytes && hash(inputBytes) !== process.env.OTK_VISUAL_INPUT_SHA256) {
    throw new Error("Visual input receipt digest mismatch");
  }
  const input: Input | undefined = inputBytes
    ? JSON.parse(inputBytes.toString("utf8"))
    : undefined;
  const beforeRoot = input ? join(gateInput!, "..", "approved") : candidateRoot;
  const candidateFiles: string[] = await inventory(candidateRoot);
  const bootstrap = input?.mode === "bootstrap" ||
    (exportOnly && !candidateFiles.length);
  if (
    registry.schema !== 1 || registry.height !== 800 ||
    registry.widths.join() !== "1280,600" ||
    !exactKeys(
      new Set(frameKeys.map((key) => key.split("@")[0])),
      registry.scenes,
    ) ||
    frameKeys.some((key) => !/^[a-z][a-z0-9-]+@(1280|600)$/.test(key)) ||
    (exportOnly
      ? candidateFiles.some((path) => !paths.includes(path))
      : !exactKeys(candidateFiles, paths))
  ) throw new Error("Incomplete visual inventory or scene registry");
  if (
    input && (
      input.schema !== 1 || input.tracked !== process.env.OTK_VISUAL_TRACKED ||
      input.base !== process.env.OTK_TEST_BASE ||
      input.candidate !== process.env.OTK_VISUAL_CANDIDATE ||
      input.map !== hash(await readFile(join(here, "scenes.json"))) ||
      !["bootstrap", "check"].includes(input.mode) ||
      (input.scope === "commit") !== perCommit ||
      (perCommit && (bootstrap || !input.diffs)) ||
      Object.keys(input.approved).some((path) =>
        bootstrap || !paths.includes(path)
      ) ||
      !exactKeys(Object.keys(input.proposed), paths) ||
      !exactKeys(await inventory(beforeRoot), Object.keys(input.approved)) ||
      registry.scenes.some((s) => !/^[a-z][a-z0-9-]+$/.test(s)) ||
      [...Object.values(input.approved), ...Object.values(input.proposed)].some(
        (s) => !/^[0-9a-f]{64}$/.test(s),
      )
    )
  ) throw new Error("Visual input receipt does not match sealed candidate");
  for (const [key, value] of Object.entries(registry.renderer)) {
    if (renderer[key] !== value) {
      throw new Error(
        `Visual renderer ${key}: expected ${value}, got ${renderer[key]}`,
      );
    }
  }
  if (
    input && bootstrap &&
    (input.intent !== null ||
      !exactKeys(Object.keys(registry.frames), frameKeys))
  ) {
    throw new Error("Bootstrap requires complete geometry and empty intent");
  }
  const draftPath = process.env.OTK_VISUAL_DRAFT_INTENT;
  const intent = input
    ? input.intent
    : exportOnly && draftPath
    ? JSON.parse(await readFile(draftPath, "utf8"))
    : null;
  const expected = intent === null
    ? new Map<string, Set<string>>()
    : parseIntent(intent, registry.frames);
  if (perCommit && intent !== null && intent.schema !== 2 && !intent.frames) {
    throw new Error(
      "Commit intent needs an issue/decision and expected paint per region",
    );
  }
  const intentID = input?.intentPath?.match(
    /^tests\/browser\/visual\/intents\/([a-z0-9][a-z0-9-]*)\.json$/,
  )?.[1];
  const diffRoot = join(here, "diffs", intentID ?? "");
  if (perCommit) {
    const required = [...expected.keys()].map((key) => `${key}.png`);
    if (
      required.length && !intentID || !input?.diffs ||
      !exactKeys(Object.keys(input.diffs), required) ||
      Object.values(input.diffs).some((digest) =>
        !/^[0-9a-f]{64}$/.test(digest)
      )
    ) {
      throw new Error(
        "Commit intent requires one tracked diff PNG per changed frame",
      );
    }
  }
  const out = join(root, "visual");
  await mkdir(out, { recursive: true });
  const receipt = {
    schema: 1,
    stage: "visual-canonical",
    mode: exportOnly ? "export-only" : input?.mode ?? "focused",
    scope: input?.scope ?? null,
    intent,
    base: input?.base ?? null,
    candidate: input?.candidate ?? null,
    tracked: input?.tracked ?? null,
    tree: process.env.OTK_TEST_TREE,
    web: process.env.OTK_VISUAL_WEB,
    renderer,
  };
  return {
    async capture(
      info: TestInfo,
      scene: string,
      width: number,
      bytes: Buffer,
      bounds: Bounds,
      renderMs: number,
      readiness?: unknown,
    ) {
      const begin = performance.now();
      const key = frameKey(scene, width);
      if (!frameKeys.includes(key) || info.title !== key) {
        throw new Error(`Unexpected capture ${key}`);
      }
      const failures: Record<string, string> = Object.create(null);
      const artifact = async (name: string, bytes: Uint8Array) => {
        const path = join(out, `${name}.png`);
        await writeFile(path, bytes);
        await info.attach(name, { path, contentType: "image/png" });
        return relative(root, path);
      };
      const frame = decode(bytes, width, registry.height);
      const row = {
        expected: [...expected.get(key) ?? []],
        actual: {},
        warnings: {} as Record<string, string>,
        bounds,
        pixels: hash(frame.data),
        pngs: {} as Record<string, string>,
        attachedDiff: null as string | null,
        renderMs,
        compareMs: 0,
      };
      const error = (region: string, reason: string) =>
        failures[`visual:${key}:${region}`] = reason;
      const finish = async () => {
        for (const [id, warning] of Object.entries(row.warnings)) {
          console.warn(`Visual warning: ${key}:${id}: ${warning}`);
        }
        await writeFile(
          join(out, `${key}.json`),
          JSON.stringify({ receipt, entry: row, failures }),
          { flag: "wx" },
        );
        if (Object.keys(failures).length) {
          throw new Error(`Visual check failed: ${JSON.stringify(failures)}`);
        }
      };
      if (readiness) {
        error("readiness", String(readiness));
        row.pngs.after = await artifact(`${key}-readiness`, bytes);
        return await finish();
      }
      const regions = registry.frames[key] ?? {};
      if (Object.hasOwn(registry.frames, key)) {
        validateRegions(width, registry.height, regions);
      }
      const path = `dark-${width}/${scene}.png`;
      const firstCapture = bootstrap ||
        (input
          ? !Object.hasOwn(input.approved, path)
          : exportOnly && !candidateFiles.includes(path));
      if (exportOnly || firstCapture) {
        row.pngs.after = await artifact(`${key}-after`, bytes);
      }
      if (firstCapture) {
        if (
          !exportOnly &&
          compareFrames(
            decode(
              await pngBytes(candidateRoot, path, input?.proposed[path]),
              width,
              registry.height,
            ),
            frame,
            {},
          ).diff
        ) {
          error("baseline", "candidate-baseline-mismatch");
        }
      } else {
        const previous = await pngBytes(
          beforeRoot,
          path,
          input?.approved[path],
        );
        const proposed = input
          ? await pngBytes(candidateRoot, path, input.proposed[path])
          : previous;
        const priorFrame = decode(previous, width, registry.height);
        const { changed, diff } = compareFrames(priorFrame, frame, regions);
        row.actual = changed;
        const edited = !proposed.equals(previous);
        const matchesCapture = !edited
          ? !diff
          : !compareFrames(decode(proposed, width, registry.height), frame, {})
            .diff;
        for (
          const issue of regionVerdict(
            changed,
            expected.get(key) ?? new Set(),
            exportOnly ? undefined : { edited, matchesCapture },
          )
        ) error(issue.id, issue.reason);
        for (
          const region of staleRegions(changed, expected.get(key) ?? new Set())
        ) {
          row.warnings[region] =
            "stale declaration: no pixels changed; remove if no longer needed";
        }
        if (diff || row.expected.length) {
          const difference = {
            width,
            height: frame.height,
            data: diff ?? new Uint8Array(frame.data.length),
          };
          row.pngs.before = await artifact(`${key}-before`, previous);
          row.pngs.after ??= await artifact(`${key}-after`, bytes);
          row.pngs.diff = await artifact(`${key}-diff`, encode(difference));
          for (const [id, change] of Object.entries(changed)) {
            if (!expected.get(key)?.has(id)) {
              error(id, spillSignal(change, row.pngs.diff, bounds));
            }
          }
          if (perCommit && row.expected.length && input?.diffs) {
            const attached = await pngBytes(
              diffRoot,
              `${key}.png`,
              input.diffs[`${key}.png`],
            );
            if (
              compareFrames(
                decode(attached, width, registry.height),
                difference,
                {},
              ).diff
            ) {
              error(
                "attachment",
                "committed diff does not match rendered diff",
              );
            } else row.attachedDiff = hash(attached);
          }
          for (
            const id of new Set([...Object.keys(changed), ...row.expected])
          ) {
            for (const [i, rect] of (regions[id] ?? []).entries()) {
              for (
                const [role, image] of [["before", priorFrame], [
                  "after",
                  frame,
                ], ["diff", difference]] as const
              ) {
                const name = `${id}-${i}-${role}`;
                row.pngs[name] = await artifact(
                  `${key}-${name}`,
                  encode(crop(image, rect)),
                );
              }
            }
          }
        }
      }
      row.compareMs = performance.now() - begin;
      await finish();
    },
  };
}
