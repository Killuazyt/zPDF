// Windows OCR can return a pair of print columns interleaved, or even join
// both sides of the gutter into one line. A DOM Range follows document order,
// so the selectable layer and its searchable text need the same reading order.
export function readingLines({width, lines}) {
  if (!width || lines.length < 3) return lines;
  const items = [];
  for (const [index,line] of lines.entries()) {
    const words = line.words.filter(w => w.text && w.width > 0 && w.height > 0);
    if (!words.length) continue;
    const top = Math.min(...words.map(w => w.y));
    const bottom = Math.max(...words.map(w => w.y + w.height));
    items.push({line, index, middle:(top+bottom)/2, height:bottom-top});
  }
  items.sort((a,b) => a.middle - b.middle);
  const rows = [];
  for (const item of items) {
    let row = rows.at(-1);
    if (!row || item.middle-row.middle > Math.min(row.height,item.height)*.55) {
      row = {middle:item.middle, height:item.height, items:[]};
      rows.push(row);
    }
    row.items.push(item);
  }
  const replacements = new Map();
  let start = 0, left = 0, right = width, pairedRows = 0, end = -1, lastPair = -1;
  function finish() {
    if (pairedRows >= 3) {
      const divider = (left + right) / 2;
      const columns = [[],[]];
      let first, lastLeft = -1, firstRight = Infinity;
      const members = [];
      for (let i = start; i <= end; i++) {
        for (const {line,index} of rows[i].items) {
          first ??= line;
          members.push(line);
          // Keep the original word objects for highlights and corrections.
          const sides = [[],[]];
          for (const word of line.words) {
            const side = word.x + word.width/2 > divider ? 1 : 0;
            sides[side].push(word);
          }
          if (i <= lastPair) {
            if (sides[0].length) lastLeft = Math.max(lastLeft,index);
            if (sides[1].length) firstRight = Math.min(firstRight,index);
          }
          for (const [side,words] of sides.entries())
            if (words.length) columns[side].push({...line, words});
        }
      }
      // Already column-major: respect the engine's order, including footnotes
      // and one-sided headings that may come immediately after the columns.
      if (lastLeft >= firstRight) {
        for (const line of members) replacements.set(line, []);
        replacements.set(first, columns.flat());
      }
    }
    pairedRows = 0; left = 0; right = width;
  }
  for (const [i,row] of rows.entries()) {
    const words = row.items.flatMap(({line}) => line.words).sort((a,b) => a.x-b.x);
    const gap = columnGap(words, width, row.height);
    const minGap = Math.max(width*.03, row.height*1.5);
    if (pairedRows && row.middle - rows[i-1].middle > row.height*3.5) finish();
    if (!gap) {
      // A short final line in one column can sit between confirmed pairs.
      if (pairedRows && (words.every(w => w.x+w.width <= left) || words.every(w => w.x >= right))) {
        end = i;
        continue;
      }
      finish();
      continue;
    }
    if (pairedRows && Math.min(right,gap[1])-Math.max(left,gap[0]) < minGap) finish();
    if (!pairedRows) start = i;
    left = Math.max(left,gap[0]); right = Math.min(right,gap[1]);
    pairedRows++; lastPair = end = i;
  }
  finish();
  return replacements.size ? lines.flatMap(line => replacements.get(line) ?? [line]) : lines;
}

function columnGap(words, width, height) {
  const left = words[0].x, right = Math.max(...words.map(w => w.x+w.width));
  let previous = left, result;
  for (const word of words) {
    const mid = (word.x + previous) / 2;
    // Avoid page numbers, list markers, and ambiguous three-column tables.
    if (word.x-previous >= Math.max(width*.03,height*1.5)
        && previous-left >= width*.085 && right-word.x >= width*.085
        && mid >= width*.23 && mid <= width*.77) {
      if (result) return null;
      result = [previous,word.x];
    }
    previous = Math.max(previous,word.x + word.width);
  }
  return result;
}
