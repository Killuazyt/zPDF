import { rpc } from "./bridge.mjs";

const el = id => document.getElementById(id);
const presets = {
  custom: { name:"", url:"", example:"服务商提供的模型 ID", hint:"支持 OpenAI 兼容的 Chat Completions 接口。" },
  bailian: { name:"阿里云百炼", url:"https://dashscope.aliyuncs.com/compatible-mode/v1", example:"例如 qwen-plus", hint:"填写百炼 API Key。其他地域或业务空间请使用控制台给出的兼容接口地址。" },
  deepseek: { name:"DeepSeek", url:"https://api.deepseek.com/v1", example:"填写 DeepSeek 平台的模型 ID", hint:"使用 DeepSeek 开放平台的 API Key。" },
  ollama: { name:"本机 Ollama", url:"http://localhost:11434/v1", example:"与 ollama list 中的模型名一致", hint:"先在 Ollama 中下载并启动模型。本机服务可以留空 API Key。" },
};
let state = { profiles:[], activeId:"" }, saved, generation = 0, busy = false, loaded = false;

function controls() {
  for (const field of el("qaModelForm").elements) {
    if (field.id !== "qaSettingsClose") field.disabled = busy || !loaded;
  }
  el("qaDeleteModel").hidden = !saved;
  testLabel();
}

function testLabel() {
  const dirty = !saved || !!el("qaKey").value || saved.baseUrl !== el("qaUrl").value.trim() ||
    saved.model !== el("qaModelId").value.trim() || saved.name !== el("qaName").value.trim();
  el("qaTestModel").textContent = dirty ? "保存并测试" : "测试连接";
  return dirty;
}

function selectProfile(id) {
  saved = state.profiles.find(p => p.id === id);
  el("qaProfiles").value = saved?.id || "";
  el("qaName").value = saved?.name || "";
  el("qaUrl").value = saved?.baseUrl || "";
  el("qaModelId").value = saved?.model || "";
  el("qaKey").value = "";
  el("qaPreset").value = Object.keys(presets).find(k => presets[k].url === saved?.baseUrl) || "custom";
  hint();
  controls();
}

function hint() {
  const preset = presets[el("qaPreset").value];
  el("qaPresetHint").textContent = preset.hint;
  el("qaModelId").placeholder = preset.example;
  el("qaKey").placeholder = saved?.hasSecret && saved.baseUrl === el("qaUrl").value.trim()
    ? "已保存，留空保留密钥" : "云服务填写密钥，本机服务可留空";
}

function render(data) {
  state = data;
  const choices = data.profiles.map(p => new Option(p.name + " · " + p.model, p.id));
  el("qaProfiles").replaceChildren(...choices, new Option("＋ 添加模型", ""));
  selectProfile(data.activeId);
}

function notify(data) {
  window.dispatchEvent(new CustomEvent("zpdf-qa-profiles", {detail:data}));
}

// Closing the dialog invalidates UI updates from an earlier connection test.
async function action(work) {
  const ticket = generation;
  busy = true; el("qaConfigStatus").textContent = ""; controls();
  try { await work(() => ticket === generation); }
  catch (error) { if (ticket === generation) el("qaConfigStatus").textContent = error.message; }
  finally { if (ticket === generation) { busy = false; controls(); } }
}

export async function showQaSettings() {
  const dialog = el("qaSettings");
  if (dialog.open) return;
  generation++; loaded = false;
  render({profiles:[],activeId:""});
  dialog.showModal();
  return action(async current => {
    el("qaConfigStatus").textContent = "正在读取模型…";
    const result = await rpc("qa/profiles");
    if (!current()) return;
    loaded = true; render(result);
    el("qaConfigStatus").textContent = "";
  });
}

const dialog = el("qaSettings");
if (dialog) {
  el("qaSettingsClose").onclick = () => dialog.close();
  dialog.addEventListener("close", () => { generation++; busy = false; el("qaKey").value = ""; });
  el("qaProfiles").onchange = event => { selectProfile(event.target.value); el("qaConfigStatus").textContent = ""; };
  el("qaUrl").oninput = hint;
  el("qaModelForm").addEventListener("input", () => {
    testLabel();
    el("qaConfigStatus").textContent = "";
  });
  el("qaPreset").onchange = event => {
    const preset = presets[event.target.value];
    el("qaName").value = preset.name; el("qaUrl").value = preset.url;
    el("qaKey").value = ""; el("qaModelId").value = "";
    hint(); testLabel(); el("qaModelId").focus();
  };
  async function saveProfile() {
    const data = await rpc("qa/save", {
      id:saved?.id, name:el("qaName").value.trim(), baseUrl:el("qaUrl").value.trim(),
      model:el("qaModelId").value.trim(), secret:el("qaKey").value,
    });
    notify(data);
    return data;
  }
  el("qaModelForm").onsubmit = event => {
    event.preventDefault();
    if (busy || !loaded) return;
    void action(async current => {
      await saveProfile();
      if (current()) dialog.close();
    });
  };
  el("qaTestModel").onclick = () => {
    if (busy || !loaded || !el("qaModelForm").reportValidity()) return;
    void action(async current => {
      if (testLabel()) {
        const data = await saveProfile();
        if (!current()) return;
        render(data);
      }
      el("qaConfigStatus").textContent = "正在发送固定测试短句…";
      await rpc("qa/test", {id:saved.id});
      if (current()) el("qaConfigStatus").textContent = "连接成功，模型已返回文字。";
    });
  };
  el("qaDeleteModel").onclick = () => {
    if (!saved || busy || !confirm("删除问答模型「" + saved.name + "」和它的已存密钥？")) return;
    void action(async current => {
      const data = await rpc("qa/delete", {id:saved.id});
      notify(data);
      if (current()) { render(data); el("qaConfigStatus").textContent = "已删除模型。"; }
    });
  };
}
