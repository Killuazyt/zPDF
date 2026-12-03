import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(fileURLToPath(import.meta.url));
const pdfjs = path.join(root, "node_modules", "pdfjs-dist");
const dist = path.join(root, "dist");
const vendor = path.join(dist, "vendor");
await mkdir(vendor, { recursive: true });
await cp(path.join(root, "src"), dist, { recursive: true });
const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const index = path.join(dist, "index.html");
await writeFile(index, (await readFile(index, "utf8")).replace("__ZPDF_VERSION__", manifest.version));
for (const asset of ["cmaps", "standard_fonts", "wasm", "iccs", "LICENSE"]) {
  await cp(path.join(pdfjs, asset), path.join(vendor, asset), { recursive: true });
}
for (const asset of ["pdf.min.mjs", "pdf.worker.min.mjs"]) {
  await cp(path.join(pdfjs, "build", asset), path.join(vendor, asset));
}
for (const asset of ["pdf_viewer.mjs", "pdf_viewer.css", "images"]) {
  await cp(path.join(pdfjs, "web", asset), path.join(vendor, asset), { recursive: true });
}
// The CSS licenses remain attached. The library ships development source map
// references even though only its production browser files are distributed.
const viewer = path.join(vendor, "pdf_viewer.mjs");
await writeFile(viewer, (await readFile(viewer, "utf8")).replace(/^\/\/# sourceMappingURL=.*$/gm, ""));
const modules = path.join(root, "node_modules");
await cp(path.join(modules, "jszip/dist/jszip.min.js"), path.join(vendor, "jszip.min.js"));
await cp(path.join(modules, "jszip/LICENSE.markdown"), path.join(vendor, "JSZip-LICENSE.txt"));
console.log("Built the local reader in web/dist");
