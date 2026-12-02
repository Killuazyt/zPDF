import { rpc } from "./bridge.mjs";

const el = id => document.getElementById(id);
const date = new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric" });

export function initLibrary(report) {
  let generation = 0;
  const coverColors = ["#335747", "#475875", "#87553d", "#67546d", "#476a70", "#795944", "#5b6450"];
  const visibleCovers = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const cover = entry.target;
      visibleCovers.unobserve(cover);
      rpc("recent/cover", { id: cover.dataset.book }).then(result => {
        if (!result?.base64 || !cover.isConnected) return;
        const image = new Image();
        image.alt = "";
        image.onload = () => { cover.classList.add("illustrated"); cover.replaceChildren(image); };
        image.src = "data:image/jpeg;base64," + result.base64;
      }).catch(() => {});
    }
  }, { root: el("empty"), rootMargin: "160px" });

  function makeCover(book, title) {
    const cover = document.createElement("span");
    cover.className = "bookCover";
    cover.dataset.book = book.id;
    cover.setAttribute("aria-hidden", "true");
    cover.style.setProperty("--binding", coverColors[(parseInt(book.id.slice(0, 6), 16) || 0) % coverColors.length]);
    const coverTitle = document.createElement("span");
    coverTitle.className = "coverTitle";
    coverTitle.textContent = title;
    cover.append(coverTitle);
    if (book.format !== "txt") visibleCovers.observe(cover);
    return cover;
  }
  async function action(operation) {
    try { await operation(); }
    catch (error) { report(error.message); }
  }
  function row(book, first) {
    const line = document.createElement("div");
    line.className = first ? "bookTile continuing" : "bookTile";
    const open = document.createElement("button");
    open.className = "bookOpen";
    const details = document.createElement("span");
    details.className = "bookDetails";
    const title = document.createElement("strong");
    title.textContent = book.title.replace(/\.(pdf|epub|txt|mobi|azw3)$/i, "") || book.title;
    const meta = document.createElement("span");
    meta.className = "bookMeta";
    const opened = new Date(book.lastOpened);
    meta.textContent = [book.format.toUpperCase(), book.position, first && Number.isFinite(opened.getTime()) && date.format(opened)].filter(Boolean).join(" · ");
    details.append(title, meta);
    if (book.missing || first) {
      const prompt = document.createElement("span");
      prompt.className = "bookPrompt";
      prompt.textContent = book.missing ? "重新定位文件" : "继续阅读 →";
      details.append(prompt);
    }
    open.append(makeCover(book, title.textContent), details);
    open.title = (book.missing ? "重新定位 " : first ? "继续阅读 " : "打开 ") + book.title;
    open.onclick = () => action(async () => {
      if (book.missing) { await rpc("recent/locate", { id: book.id }); return; }
      const result = await rpc("recent/open", { id: book.id });
      if (result?.missing) {
        report("原位置已找不到这本书，请重新定位。");
        await rpc("recent/locate", { id: book.id });
        await refresh();
      }
    });
    const remove = document.createElement("button");
    remove.className = "bookRemove";
    remove.textContent = "移除";
    remove.title = "从近期移除 " + book.title;
    remove.setAttribute("aria-label", remove.title);
    remove.onclick = () => action(async () => { await rpc("recent/remove", { id: book.id }); await refresh(); });
    line.append(open, remove);
    return line;
  }
  async function refresh() {
    const ticket = ++generation;
    try {
      const books = await rpc("recent/list");
      if (ticket !== generation) return;
      visibleCovers.disconnect();
      const [first, ...rest] = books;
      el("welcome").hidden = !!first;
      el("library").hidden = !first;
      el("continueBook").replaceChildren(...(first ? [row(first, true)] : []));
      el("recentBooks").replaceChildren(...rest.map(book => row(book, false)));
      if (!rest.length && first) el("recentBooks").textContent = "暂无其他近期图书";
    } catch (err) { if (!el("empty").hidden) report(err.message); }
  }
  el("clearRecent").onclick = () => action(async () => {
    if (!confirm("清空近期阅读记录？图书和阅读位置会保留。")) return;
    await rpc("recent/clear");
    await refresh();
  });
  return refresh;
}
