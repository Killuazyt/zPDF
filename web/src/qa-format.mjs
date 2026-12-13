// Model output is untrusted. Build only local text, emphasis and code nodes.
// In particular, never parse HTML, load images, or follow Markdown links.
export function renderAnswer(box, text) {
  if (text.length > 64000 || !/[#*`-]/.test(text)) { box.textContent = text; return; }
  const fragment = document.createDocumentFragment();
  let fenced = false, tokens = 0;
  for (const [index,line] of text.split(/\r?\n/).entries()) {
    if (index > 0) fragment.append("\n");
    if (index > 1500 || tokens > 2000) { box.textContent = text; return; }
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) {
      const code = document.createElement("code");
      code.textContent = line; fragment.append(code); continue;
    }
    const heading = /^#{1,6}\s+/.exec(line);
    const parent = heading ? document.createElement("strong") : fragment;
    if (heading) { parent.className = "qaSubheading"; fragment.append(parent); }
    const body = line.slice(heading?.[0].length || 0).replace(/^(\s*)[-*]\s+/,"$1• ");
    let cursor = 0;
    for (const part of body.matchAll(/\*\*([^*]+)\*\*|`([^`]+)`/g)) {
      if (++tokens > 2000) { box.textContent = text; return; }
      const inline = document.createElement(part[1] ? "strong" : "code");
      inline.textContent = part[1] || part[2];
      parent.append(body.slice(cursor,part.index),inline);
      cursor = part.index + part[0].length;
    }
    parent.append(body.slice(cursor));
  }
  box.replaceChildren(fragment);
}
