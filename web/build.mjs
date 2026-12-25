import { cp, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(fileURLToPath(import.meta.url));
const pdfjs = path.join(root, "node_modules", "pdfjs-dist");
const dist = path.join(root, "dist");
const vendor = path.join(dist, "vendor");
// dotnet publish includes everything in dist. Never carry a stale asset or
// an unrelated local file into the next distribution.
const source = path.join(root, "src");
const bundled = new Set(["index.html", "reading-desk.webp", "zpdf-mark.png",
  "vendor/epub-core.mjs", "vendor/epubcfi.mjs", "vendor/epubjs-LICENSE.txt",
  "vendor/epubjs-NOTICE.txt", "vendor/foliate-js/LICENSE", "vendor/foliate-js/mobi.js"]);
const files = [];
for (const file of await readdir(source, {recursive:true,withFileTypes:true})) {
  const name = path.relative(source,path.join(file.parentPath,file.name)).split(path.sep).join("/");
  if (file.isSymbolicLink()) throw new Error("Unsupported source link: "+name);
  if (file.isFile() && (bundled.has(name) || /^[a-z0-9-]+\.(css|mjs)$/.test(name))) files.push(name);
}
if (await lstat(dist).then(s=>s.isSymbolicLink(),e=>{ if (e.code!=="ENOENT") throw e; }))
  throw new Error("web/dist must be a regular build directory.");
await rm(dist,{recursive:true,force:true,maxRetries:3});
await mkdir(path.join(vendor,"foliate-js"), { recursive: true });
for (const name of files) await cp(path.join(source,name),path.join(dist,name));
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
