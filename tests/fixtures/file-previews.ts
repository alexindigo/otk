// SPDX-License-Identifier: LGPL-3.0-only
export const filePreviewText = Array.from(
  { length: 200 },
  (_, i) => `Line ${i + 1}`,
).join("\n");
export const filePreviewSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="2400"><rect width="800" height="2400" fill="orange"/></svg>';
export const filePreviewHtml =
  '<!doctype html><html><head><base href="../"><link rel="stylesheet" href="web/tokens.css"><script type="module" src="web/preview.js"></script></head><body><h1>Local HTML</h1><img src="shots/a.svg" alt="Relative drawing"><div class="css-drawing">CSS drawing</div><div style="background-image:url(shots/css.svg)">Inline style</div></body></html>';
export const filePreviewAssets = {
  "web/tokens.css":
    '@import "./theme.css"; .css-drawing { background-image: url("../shots/css.svg"); width: 80px; height: 80px; }',
  "web/theme.css": "h1 { color: rgb(17, 83, 149); }",
  "shots/css.svg":
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="blue"/></svg>',
  "customer-notes.txt": "private sibling data",
  "web/preview.js":
    'const data = await fetch("data.json").then((response) => response.json()); document.documentElement.dataset.scriptLoaded = String(data.ready);',
  "data.json": '{"ready":true}',
};
export const filePreviewLink =
  "https://example.test/status?next=%2Fsettings&flow=fixture";

/** ASCII PDF with a binary comment, which has no in-app text preview. */
export function samplePdf(): string {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
  ];
  let pdf = "%PDF-1.4\n%\0fixture\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += "xref\n0 4\n0000000000 65535 f \n";
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  return pdf +
    `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

export const filePreviewFiles = {
  "notes/plan.md": filePreviewText,
  "shots/a.svg": filePreviewSvg,
  "notes/page.html": filePreviewHtml,
  "notes/large.html": "<!doctype html><h1>Truncated HTML source</h1>" +
    " ".repeat(300_000),
  "notes/file.pdf": samplePdf(),
};
