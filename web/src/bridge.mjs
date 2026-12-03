export const endpoint = window.chrome?.webview;
const requests = new Map();
let documentCallback;
let errorCallback;
export function onDocument(callback) { documentCallback = callback; }
export function onError(callback) { errorCallback = callback; }
endpoint?.addEventListener("message", event => {
  const msg = event.data;
  if (msg?.event === "document") {
    documentCallback?.(msg.data);
    return;
  }
  if (msg?.event === "error") {
    errorCallback?.(msg.data?.message || "打开文件失败");
    return;
  }
  const pending = requests.get(msg?.id);
  if (!pending) return;
  clearTimeout(pending.timer);
  requests.delete(msg.id);
  if (msg.ok) pending.resolve(msg.result);
  else pending.reject(new Error(typeof msg.error === "string" ? msg.error : msg.error?.message || "请求失败"));
});
export function rpc(type, payload = {}) {
  if (!endpoint) return Promise.reject(new Error("请在 zPDF 桌面应用中打开阅读器。"));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const recognizing = type === "ocr" || type === "ocr/region" || type === "ocr/correct";
    // The native file picker waits for the user and may remain open indefinitely.
    const timer = type === "open" || type === "recent/locate" ? null : setTimeout(() => {
      requests.delete(id);
      reject(new Error(recognizing ? "识别超时，请尝试框选局部文字。" : "请求超时，请重试。"));
    }, recognizing ? 180000 : 120000);
    requests.set(id, { resolve, reject, timer });
    try { endpoint.postMessage({ id, type, payload }); }
    catch (error) { requests.delete(id); clearTimeout(timer); reject(error); }
  });
}
