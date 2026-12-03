const clamp = value => Math.max(0, Math.min(1, value));

function unrotate([x, y], angle) {
  if (angle === 90) return [y, 1 - x];
  if (angle === 180) return [1 - x, 1 - y];
  if (angle === 270) return [1 - y, x];
  return [x, y];
}

function bounds([ax, ay], [bx, by]) {
  return { x: Math.min(ax, bx), y: Math.min(ay, by), width: Math.abs(ax-bx), height: Math.abs(ay-by) };
}

// A drag through the middle of a line can be only one pixel high. Give that
// gesture a line-height crop and show the very same rectangle before release.
export function regionForDrag(start, end, {rotation, screen, pageHeight, cached}) {
  const a = unrotate(start, rotation), b = unrotate(end, rotation);
  const rect = bounds(a, b);
  const sideways = rotation % 180 !== 0;
  if (rect.width * (sideways ? screen.height : screen.width) < 4) return null;
  if (rect.height * (sideways ? screen.width : screen.height) < 5) {
    const y = (a[1]+b[1])/2;
    const halfHeight = Math.min(.025, 7 / Math.max(1, pageHeight));
    let top = y-halfHeight, bottom = y+halfHeight, distance = Infinity;
    for (const line of cached?.lines || []) {
      const words = line.words.filter(w => w.x/cached.width < rect.x+rect.width && (w.x+w.width)/cached.width > rect.x);
      if (!words.length) continue;
      const y1 = Math.min(...words.map(w=>w.y))/cached.height;
      const y2 = Math.max(...words.map(w=>w.y+w.height))/cached.height;
      const delta = Math.abs((y1+y2)/2-y);
      if (delta < distance && y >= y1-halfHeight/2 && y <= y2+halfHeight/2) {
        top = y1-1/cached.height; bottom = y2+1/cached.height; distance = delta;
      }
    }
    rect.y = clamp(top); rect.height = clamp(bottom)-rect.y;
  }
  const corners = [[rect.x, rect.y], [rect.x+rect.width, rect.y+rect.height]];
  return { region: rect, preview: bounds(...corners.map(pt=>unrotate(pt, (360-rotation)%360))) };
}

export function selectedLines(result, rect) {
  return result.lines.map(line => line.words.filter(word => {
    const x = (word.x+word.width/2)/result.width, y = (word.y+word.height/2)/result.height;
    return x >= rect.x && x <= rect.x+rect.width && y >= rect.y && y <= rect.y+rect.height;
  })).filter(words=>words.length);
}
