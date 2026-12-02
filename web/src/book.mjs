import { PDFDataRangeTransport } from "./vendor/pdf.min.mjs";
import { rpc } from "./bridge.mjs";

export const chunkSize = 256 * 1024;
async function readChunk(fingerprint, begin, end) {
  const { base64 } = await rpc("book/read", { fingerprint, begin, end });
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(base64)
    : Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
  if (bytes.length !== end - begin) throw new Error("读取到的文件长度发生变化，请重新打开图书。");
  return bytes;
}
export async function readBookBytes(info, signal) {
  if (!Number.isSafeInteger(info.length) || info.length <= 0) throw new Error("图书为空或文件长度不可用。");
  const bytes = new Uint8Array(info.length);
  for (let begin = 0; begin < bytes.length; begin += chunkSize) {
    signal?.throwIfAborted();
    bytes.set(await readChunk(info.fingerprint, begin, Math.min(begin + chunkSize, bytes.length)), begin);
  }
  signal?.throwIfAborted();
  return bytes;
}
export async function bookSource(info, fail) {
  if (!Number.isSafeInteger(info.length) || info.length <= 0) throw new Error("PDF 文件为空或长度不可用。");
  const first = await readChunk(info.fingerprint, 0, Math.min(chunkSize, info.length));
  if (first.length === info.length) return { data: first };
  class DesktopRangeTransport extends PDFDataRangeTransport {
    aborted = false;
    async requestDataRange(begin, end) {
      try {
        const data = new Uint8Array(end - begin);
        for (let offset = begin; offset < end; offset += chunkSize) {
          if (this.aborted) return;
          const block = await readChunk(info.fingerprint, offset, Math.min(offset + chunkSize, end));
          data.set(block, offset - begin);
        }
        if (!this.aborted) this.onDataRange(begin, data);
      } catch (err) {
        if (!this.aborted) { this.aborted = true; fail(err); }
      }
    }
    abort() { this.aborted = true; }
  }
  return { range: new DesktopRangeTransport(info.length, first, true, info.name), rangeChunkSize: chunkSize };
}
