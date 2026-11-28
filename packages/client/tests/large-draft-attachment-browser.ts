// SPDX-License-Identifier: LGPL-3.0-only
// Browser consumer for the Draft/Reload owners, bundled for the Chromium proof.
// The fixture bypasses upload policy intentionally: no 50 MiB native upload.
import { createDrafts } from "../drafts.ts";
import { createReload } from "../reload.ts";

const key = "local/large-draft";
const name = "large.bin";
const bytes = "Aa/7".repeat(Math.floor((50 * 1024 * 1024) / 3)) + "AQI=";
const drafts = createDrafts(undefined, {
  scope: "synthetic-tab",
  unavailable: (file) => {
    throw new Error(`Missing ${file.name}`);
  },
});
const reload = createReload({
  storage: sessionStorage,
  files: drafts.reloadFiles,
  owners: { drafts },
  navigate: () => location.reload(),
});
await reload.ready;
if (!sessionStorage.getItem("otk.reload.v1")) {
  drafts.writer(key)({
    input: "Unsent",
    mode: "normal",
    chips: [{
      id: "large",
      label: name,
      part: {
        kind: "file",
        source: "upload",
        name,
        mime: "application/octet-stream",
        dataBase64: bytes,
      },
    }],
  });
  await reload.run();
} else {
  const saved = sessionStorage.getItem("otk.reload.v1")!;
  const draft = drafts.current(key);
  const part = draft.chips[0]?.part;
  const exact = part?.kind === "file" && part.source === "upload" &&
    part.dataBase64 === bytes;
  const referenceOnly = saved.length < 4096 &&
    !saved.includes(bytes.slice(0, 64));
  document.body.textContent = exact && referenceOnly && draft.input === "Unsent"
    ? `PASS: 50 MiB, ${saved.length} checkpoint chars`
    : "FAIL: incomplete attachment or checkpoint";
}
