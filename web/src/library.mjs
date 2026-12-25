import { rpc } from "./bridge.mjs";

const el = id => document.getElementById(id);
const date = new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric" });

export function readingProgress(info, page, total, within) {
  if (!Number.isInteger(page) || !Number.isInteger(total) || page < 1 || page > total) return null;
  const label = info.format === "pdf" ? `第 ${page} / ${total} 页` : `第 ${page} / ${total} 节`;
  if (info.format !== "pdf" && Number.isFinite(within)) {
    const fraction = (page-1+Math.min(1,Math.max(0,within))) / total;
    return {label:label+" · "+Math.floor(fraction*100)+"%", total, fraction};
  }
  return { label, total, fraction: page / total };
}

function savedProgress(book) {
  try {
    if (book.format === "pdf") {
      const saved = JSON.parse(localStorage.getItem("position/" + book.id));
      return readingProgress(book, saved?.activePage ?? saved?.page, saved?.count);
    }
    const saved = JSON.parse(localStorage.getItem("epub-position/" + book.id));
    return readingProgress(book, saved?.index + 1, saved?.count,saved?.within);
  } catch { return null; }
}

export function displayTitle(name) {
  const title = name.replace(/\.(pdf|epub|txt|mobi|azw3)$/i, "");
  return title.replace(/\s*\((?:z-library|1lib)\.[^()]*\)$/i, "") || title || name;
}

export function initLibrary(report) {
  let generation = 0, books = [], matching = false;
  const filter = el("shelfFilter");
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
    title.textContent = displayTitle(book.title);
    const meta = document.createElement("span");
    meta.className = "bookMeta";
    const opened = new Date(book.lastOpened);
    const progress = savedProgress(book);
    const location = book.format === "pdf" && progress ? progress.label : book.position;
    meta.textContent = [book.format.toUpperCase(), location, first && Number.isFinite(opened.getTime()) && date.format(opened)].filter(Boolean).join("  ·  ");
    details.append(title, meta);
    if (progress && (progress.total > 1 || progress.fraction < 1)) {
      const track = document.createElement("progress");
      track.value = progress.fraction;
      track.setAttribute("aria-label",progress.label);
      track.title = progress.label;
      details.append(track);
    }
    if (book.missing || first) {
      const prompt = document.createElement("span");
      prompt.className = "bookPrompt";
      prompt.textContent = book.missing ? "重新定位文件" : "继续阅读";
      details.append(prompt);
    }
    open.append(makeCover(book, title.textContent), details);
    if (first) {
      const art = new Image();
      art.alt = ""; art.className = "deskArt"; art.src = "./reading-desk.webp";
      open.append(art);
    }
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
  function renderBooks() {
    visibleCovers.disconnect();
    const missing = books.filter(book=>book.missing).length;
    el("missingBooks").hidden = !missing && !matching;
    el("matchBooks").hidden = matching;
    el("cancelMatch").hidden = !matching;
    el("missingInfo").textContent = matching ? "正在核对所选文件的内容…" :
      missing+" 本图书需要重新定位。选择原文件即可关联，改过文件名也可以。";
    const query = filter.value.trim().toLowerCase();
    const [first, ...rest] = books;
    const found = query ? books.filter(b => (b.title + " " + b.format).toLowerCase().includes(query)) : rest;
    el("welcome").hidden = !!first;
    el("library").hidden = !first;
    el("continueBook").hidden = !!query;
    el("continueBook").replaceChildren(...(first && !query ? [row(first,true)] : []));
    el("shelfHeading").textContent = query ? "搜索结果 · " + found.length : "近期阅读";
    el("clearRecent").hidden = !!query;
    el("recentBooks").replaceChildren(...found.map(book => row(book,false)));
    if (!found.length && first) el("recentBooks").textContent = query ? "没有匹配的图书" : "暂无其他近期图书";
  }
  filter.oninput = renderBooks;
  filter.onkeydown = e => {
    if (e.key === "Enter" && !e.isComposing && filter.value.trim()) el("recentBooks").querySelector(".bookOpen")?.click();
  };
  async function refresh() {
    const ticket = ++generation;
    try {
      const result = await rpc("recent/list");
      if (ticket !== generation) return;
      books = result;
      if (!books.length) filter.value = "";
      renderBooks();
    } catch (err) { if (!el("empty").hidden) report(err.message); }
  }
  el("clearRecent").onclick = () => action(async () => {
    if (!confirm("清空近期阅读记录？图书和阅读位置会保留。")) return;
    await rpc("recent/clear");
    await refresh();
  });
  el("cancelMatch").onclick = () => action(()=>rpc("recent/cancel-match"));
  el("matchBooks").onclick = () => action(async () => {
    if (matching) return;
    matching = true; renderBooks();
    try {
      const result = await rpc("recent/match");
      if (result && !el("empty").hidden) report("已重新定位 "+result.matched+" 本图书。"+
        (result.unreadable ? result.unreadable+" 个文件无法读取。" : "")+
        (result.matched ? "" : "请确认选择了相同格式和内容的原文件。"));
    } finally { matching = false; await refresh(); }
  });
  return refresh;
}
