import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { asEpub } from "../src/other-books.mjs";

// The desktop shell loads this same UMD build from its offline vendor folder.
globalThis.window = { JSZip };
globalThis.document = { createElement: () => ({}), head: { append: script => script.onload() } };

async function textChapters(bytes) {
  const file = await asEpub({ name: "读本.txt", fingerprint: "test" }, bytes);
  const archive = await JSZip.loadAsync(file);
  assert.equal(await archive.file("mimetype").async("string"), "application/epub+zip");
  return Promise.all(archive.file(/^OEBPS\/chapter-\d+\.xhtml$/).map(f => f.async("string")));
}

test("TXT chooses UTF-8, UTF-16 LE/BE BOM, and GB18030", async () => {
  const chapters = "第一章 阅读\n中文";
  const utf16 = Buffer.from("\ufeff" + chapters, "utf16le");
  for (const data of [Buffer.from("\ufeff" + chapters), utf16, Buffer.from(utf16).swap16(),
    utf16.subarray(2), Buffer.from(utf16).swap16().subarray(2),
    Buffer.from("b5dad2bbd5c220d4c4b6c10ad6d0cec4", "hex")]) {
    const [section] = await textChapters(data);
    assert.match(section, /<h1>第一章 阅读<\/h1>/);
    assert.match(section, /<p>中文<\/p>/);
  }
});

test("TXT preserves paragraph order, chapter breaks and literal markup", async () => {
  const data = Buffer.from("Introduction\nChapter 1\n<hello> & goodbye\r\n\r\n第二章 书\r收尾。");
  const sections = await textChapters(data);
  assert.equal(sections.length, 3);
  assert.match(sections[1], /&lt;hello&gt; &amp; goodbye/);
  assert.match(sections[2], /第二章 书.*收尾。/s);
});

test("empty text, damaged records and protected Kindle files have actionable errors", async () => {
  await assert.rejects(textChapters(Buffer.from(" \n")), /没有可阅读/);
  await assert.rejects(asEpub({name:"bad.azw3"}, new Uint8Array(20)), /文件头/);
  const protectedFile = Buffer.alloc(120);
  protectedFile.write("BOOKMOBI", 60);
  protectedFile.writeUInt16BE(1, 76);
  protectedFile.writeUInt32BE(88, 78);
  protectedFile.writeUInt16BE(2, 100);
  await assert.rejects(asEpub({name:"protected.mobi"}, protectedFile), /DRM/);
});
