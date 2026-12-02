import assert from "node:assert/strict";
import { test } from "node:test";
import { getDocument, GlobalWorkerOptions } from "../dist/vendor/pdf.min.mjs";

// Two objects far apart force PDF.js to request the end of the document
// before the middle. The fixture is generated locally and contains no books.
const text = "BT /F1 18 Tf 32 130 Td (Native range reader) Tj ET";
const objects = [
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 180] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  "<< /Length " + text.length + " >>\nstream\n" + text + "\nendstream",
];
let pdf = "%PDF-1.5\n";
const offsets = [];
for (const [index, object] of objects.entries()) {
  offsets.push(String(pdf.length).padStart(10, "0") + " 00000 n \n");
  pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
}
pdf += "%" + "x".repeat(1_500_000) + "\n";
const xref = pdf.length;
pdf += "xref\n0 6\n0000000000 65535 f \n" + offsets.join("") +
  "trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n" + xref + "\n%%EOF";
const bytes = Buffer.from(pdf, "ascii");
const info = { name: "range.pdf", fingerprint: "local-test", length: bytes.length };

const host = new EventTarget();
globalThis.window = { chrome: { webview: host } };
const { bookSource, chunkSize } = await import("../dist/book.mjs");
// Mozilla's compatibility worker supplies the newer JS built-ins missing
// from Node 22/24. The range transport under test is the shipped browser code.
GlobalWorkerOptions.workerSrc = new URL("../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs", import.meta.url).href;
function mockHost(read) {
  const ranges = [];
  host.postMessage = ({ id, type, payload }) => {
    assert.equal(type, "book/read");
    const { fingerprint, begin, end } = payload;
    assert.equal(fingerprint, info.fingerprint);
    assert.ok(begin >= 0 && begin < end && end <= bytes.length && end - begin <= chunkSize);
    ranges.push([begin, end]);
    Promise.resolve().then(() => read ? read(begin, end) : bytes.subarray(begin, end)).then(
      chunk => ({ id, ok: true, result: { base64: chunk.toString("base64") } }),
      error => ({ id, ok: false, error: error.message }),
    ).then(data => host.dispatchEvent(new MessageEvent("message", { data })));
  };
  return ranges;
}

test("PDF.js opens a document using only bounded desktop range reads", async () => {
  const ranges = mockHost();
  const source = await bookSource(info, assert.fail);
  const task = getDocument({ ...source, disableStream: true, disableAutoFetch: true, useSystemFonts: true });
  try {
    const doc = await task.promise;
    assert.equal(doc.numPages, 1);
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    assert.ok(content.items.some(item => item.str === "Native range reader"));
    assert.deepEqual(ranges[0], [0, chunkSize]);
    assert.ok(ranges.some(([, end]) => end === bytes.length));
  } finally { await task.destroy(); }
});

test("a large PDF.js range receives one complete contiguous reply", async () => {
  mockHost();
  const { range } = await bookSource(info, assert.fail);
  const received = [];
  range.transportReady(event => received.push(event));
  const begin = 311, end = chunkSize * 3 + 123;
  await range.requestDataRange(begin, end);
  assert.equal(received.length, 1);
  assert.equal(received[0].begin, begin);
  assert.deepEqual(Buffer.from(received[0].chunk), bytes.subarray(begin, end));
});

test("a short native read reports an error and stops the transport", async () => {
  const ranges = mockHost((begin, end) => bytes.subarray(begin, begin === 0 ? end : end - 1));
  const errors = [];
  const { range } = await bookSource(info, err => errors.push(err));
  range.transportReady(() => assert.fail("Incomplete data reached PDF.js"));
  await range.requestDataRange(chunkSize, 4 * chunkSize);
  await range.requestDataRange(2 * chunkSize, 3 * chunkSize);
  assert.equal(errors.length, 1);
  assert.equal(ranges.length, 2);
});

test("switching books drops an in-flight read from the old document", async () => {
  let release;
  const ranges = mockHost((begin, end) => begin === 0 ? bytes.subarray(begin, end)
    : new Promise(resolve => { release = () => resolve(bytes.subarray(begin, end)); }));
  const { range } = await bookSource(info, assert.fail);
  range.transportReady(() => assert.fail("Old document delivered data after cancellation"));
  const reading = range.requestDataRange(chunkSize, 4 * chunkSize);
  await Promise.resolve();
  range.abort();
  release();
  await reading;
  assert.equal(ranges.length, 2);
});
