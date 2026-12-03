export function wordSeparator(previous, word) {
  if (!previous) return "";
  if (word.joinBefore != null) return word.joinBefore;
  const next = word.text;
  if (!next || /^\s|^[,.;:!?，。；：、！？)\]”’]/u.test(next)) return "";
  if (/[\p{Script=Han}，。；：、！？]$/u.test(previous) && /^\p{Script=Han}/u.test(next)) return "";
  return /[\s([“‘]$/u.test(previous) ? "" : " ";
}

export function joinOcrWords(words) {
  let text = "";
  for (const word of words) text += wordSeparator(text, word) + word.text;
  return text;
}

// Anchor only the touched words in each row so unselected neighbors survive saving.
export function correctionRows(result, lines) {
  return lines.filter(words => words.length).map(words => {
    const left = Math.min(...words.map(w => w.x)), top = Math.min(...words.map(w => w.y));
    const right = Math.max(...words.map(w => w.x + w.width)), bottom = Math.max(...words.map(w => w.y + w.height));
    return { text: joinOcrWords(words), region: { x: left / result.width, y: top / result.height,
      width: (right-left) / result.width, height: (bottom-top) / result.height } };
  });
}
