// Offsets always refer to the original UTF-16 string, so they can be
// converted back to DOM Ranges or PDF text item coordinates.
const han = /\p{Script=Han}/u;
const latin = /[A-Za-z]/;
const escape = ch => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function compileQuery(value) {
  const words = value.trim().split(/\s+/u);
  if (!words[0]) return null;
  const parts = words.map(word => {
    let result = "", previous = "";
    for (const ch of word) {
      if (han.test(previous) && han.test(ch)) result += "\\s*";
      // Retain source offsets for split words such as "clar-\nity".
      // An explicit hyphen or soft hyphen remains searchable as typed.
      if (latin.test(previous) && latin.test(ch)) result += "(?:(?:[ \\t]?[-‐][ \\t]*\\r?\\n|\\u00ad)\\s*)?";
      if (/^[-‐\u00ad]$/u.test(previous) && latin.test(ch)) result += "(?:[ \\t]*\\r?\\n\\s*)?";
      result += escape(ch);
      previous = ch;
    }
    return result;
  });
  return new RegExp(parts.join("\\s+"), "giu");
}

export function* findMatches(text, query) {
  query.lastIndex = 0;
  for (let match; (match = query.exec(text));) {
    const start = match.index, end = start + match[0].length;
    const before = text.slice(Math.max(0,start-25),start).replace(/\s+/gu," ").trimStart();
    const found = match[0].replace(/\s+/gu," ");
    const after = text.slice(end,end+35).replace(/\s+/gu," ").trimEnd();
    yield {start,end,snippet:before+found+after,matchStart:before.length,matchEnd:before.length+found.length};
  }
}

const block = new Set("address article aside blockquote br caption dd div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table td th tr ul".split(" "));
const skip = new Set("script style link meta base iframe frame object embed form input button audio video source noscript template svg".split(" "));

// Use the same traversal on passive archive XML and on the displayed HTML.
// Only text nodes are retained; chapter images, fonts and CSS aren't loaded
// while indexing other chapters.
export function chapterText(root, keepNodes = false) {
  const pieces = [], nodes = [];
  let length = 0;
  function visit(node) {
    if (node.nodeType === 3 || node.nodeType === 4) {
      const value = node.nodeValue;
      if (keepNodes && value) nodes.push({start:length, end:length + value.length, node});
      pieces.push(value); length += value.length;
      return;
    }
    const tag = node.localName?.toLowerCase();
    if (!tag || skip.has(tag)) return;
    if (block.has(tag)) { pieces.push("\n"); length++; }
    for (const child of node.childNodes) visit(child);
    if (block.has(tag)) { pieces.push("\n"); length++; }
  }
  if (root) visit(root);
  return {text:pieces.join(""), nodes};
}

export function rangeForMatch(doc, nodes, {start,end}) {
  const first = nodes.find(part => part.end > start && part.start < end);
  const last = nodes.findLast(part => part.start < end && part.end > start);
  if (!first || !last) return null;
  const range = doc.createRange();
  range.setStart(first.node, Math.max(0,start - first.start));
  range.setEnd(last.node, Math.min(last.end,end) - last.start);
  return range;
}
