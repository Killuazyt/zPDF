import { rpc } from "./bridge.mjs";
import { showQaSettings } from "./qa-settings.mjs";
const el = id => document.getElementById(id);
export const settings = { provider: "compatible", target: "zh", ocrLanguage: "auto", auto: true, canTranslate: false };
let changed, profileVersion = 0, original;
let writing = false;
const msg = text => { el("configMessage").textContent = text; };
function paint(s) {
  original = s;
  el("provider").value = s.provider;
  el("baseUrl").value = s.baseUrl || "";
  el("model").value = s.model || "";
  el("target").value = s.target || "zh";
  el("ocrLanguage").value = s.ocrLanguage || "auto";
  el("manualTranslation").checked = !s.auto;
  el("idField").hidden = s.provider !== "aliyun";
  el("accessKeyId").value = s.accessKeyId || "";
  el("baseField").hidden = s.provider !== "compatible";
  el("modelField").hidden = s.provider === "aliyun";
  el("secretLabel").textContent = s.provider === "aliyun" ? "AccessKey Secret" : "API Key";
  el("secret").value = "";
  updateHint();
}
function updateHint() {
  const same = original?.hasSecret && el("baseUrl").value === (original.baseUrl || "") && el("accessKeyId").value === (original.accessKeyId || "");
  el("secret").placeholder = same ? "已保存，留空以保留" : "输入密钥";
}
function draft() {
  return {
    provider: el("provider").value, baseUrl: el("baseUrl").value.trim(),
    model: el("model").value.trim(), accessKeyId: el("accessKeyId").value.trim(),
    secret: el("secret").value, target: el("target").value, auto: !el("manualTranslation").checked,
    ocrLanguage: el("ocrLanguage").value,
  };
}
async function loadProfile(provider) {
  const version = ++profileVersion;
  const shared = provider ? { target: el("target").value, auto: !el("manualTranslation").checked, ocrLanguage: el("ocrLanguage").value } : {};
  setBusy(true);
  try {
    const profile = await rpc("settings/get", provider ? { provider } : {});
    if (version !== profileVersion) return;
    paint({ ...profile, ...shared });
    msg("");
  } catch (err) {
    if (version !== profileVersion) return;
    // A failed profile switch must never leave the prior profile's fields
    // visible under the new provider.
    if (original) paint(original);
    msg(err.message);
  } finally { if (version === profileVersion) setBusy(false); }
}
function setBusy(flag) {
  writing = flag;
  for (const input of el("configForm").elements) if (input.id !== "closeSettings") input.disabled = flag;
}
export async function showSettings() {
  const dialog = el("settings");
  if (!dialog.open) dialog.showModal();
  msg("读取配置中…");
  await loadProfile();
}
export function initSettings(onChange) {
  changed = onChange;
  el("qaManage").onclick = showQaSettings;
  rpc("settings/get").then(s => { Object.assign(settings, s); changed(); }).catch(() => {});
  el("provider").onchange = () => loadProfile(el("provider").value);
  el("accessKeyId").oninput = el("baseUrl").oninput = updateHint;
  el("closeSettings").onclick = () => el("settings").close();
  el("settings").addEventListener("close", () => {
    el("secret").value = "";
    profileVersion++;
    setBusy(false);
  });
  el("configForm").onsubmit = async e => {
    e.preventDefault();
    if (writing) return;
    setBusy(true);
    try {
      const values = draft();
      await rpc("settings/save", values);
      const s = await rpc("settings/get");
      const translationChanged = values.secret.length > 0 ||
        ["provider", "baseUrl", "accessKeyId", "model", "target", "auto"].some(key => s[key] !== settings[key]);
      Object.assign(settings, s);
      paint(s);
      changed(translationChanged);
      msg("设置已保存。");
    } catch (err) { msg(err.message); }
    finally { setBusy(false); }
  };
  el("test").onclick = async () => {
    setBusy(true);
    msg("正在测试…");
    try {
      const form = draft();
      if (!original || form.secret || form.provider !== settings.provider ||
        ["baseUrl", "model", "accessKeyId"].some(key => form[key] !== (original[key] || ""))) {
        msg("请先保存当前服务配置，再测试连接。"); return;
      }
      const result = await rpc("settings/test");
      msg(result?.message || "连接成功。");
    } catch (err) { msg(err.message); }
    finally { setBusy(false); }
  };
}
