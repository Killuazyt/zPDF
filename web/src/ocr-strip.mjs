// Read only a narrow strip around the starting point. Its axes match the page
// used by Windows OCR regardless of the reader's current quarter turn.
export function sampleLineStrip(canvas, rotation, center, pageHeight) {
  if (!canvas?.width || !canvas.height) return null;
  // PDF.js may continue displaying the previous raster under a CSS rotation
  // while it renders the new one. Undo only the raster's own orientation.
  const cssRotation = /^rotate\((90|180|270)deg\)/.exec(canvas.style.transform);
  if (cssRotation) rotation = (360 + rotation - Number(cssRotation[1])) % 360;
  const sideways = rotation % 180 !== 0;
  const sourceWidth = sideways ? canvas.height : canvas.width;
  const sourceHeight = sideways ? canvas.width : canvas.height;
  const scale = Math.min(1, 1280 / sourceWidth);
  const width = Math.round(sourceWidth * scale), pagePixels = Math.round(sourceHeight * scale);
  const radius = Math.max(12, Math.ceil(28 * pagePixels / pageHeight));
  const top = Math.max(0, Math.floor(center * pagePixels) - radius);
  const height = Math.min(pagePixels - top, radius * 2 + 1);
  const strip = document.createElement("canvas");
  strip.width = width; strip.height = height;
  const ctx = strip.getContext("2d", {willReadFrequently:true});
  if (!ctx || width < 1 || height < 1) return null;
  ctx.fillStyle = "white"; ctx.fillRect(0, 0, width, height);
  ctx.translate(0,-top);
  ctx.scale(width/sourceWidth, pagePixels/sourceHeight);
  if (rotation === 90) ctx.transform(0,-1,1,0,0,sourceHeight);
  else if (rotation === 180) ctx.transform(-1,0,0,-1,sourceWidth,sourceHeight);
  else if (rotation === 270) ctx.transform(0,1,-1,0,sourceWidth,0);
  ctx.drawImage(canvas,0,0);
  const rgba = ctx.getImageData(0,0,width,height).data;
  return {width,height,pagePixels,top,rgba};
}

// Find horizontal ink bands using only the columns the reader dragged across.
// Disconnected dots and ascenders may share a row even with a narrow white gap.
export function inkBandForDrag(scan, rect, y, pageHeight) {
  const {width,height,pagePixels,top,rgba} = scan;
  const center = y * pagePixels - top;
  const pxPerPoint = pagePixels / pageHeight;
  const from = Math.max(0, Math.floor(rect.x*width)), to = Math.min(width, Math.ceil((rect.x+rect.width)*width));
  const step = Math.max(1, Math.floor((to-from)/360));
  const low = Math.max(0, Math.floor(center-22*pxPerPoint));
  const high = Math.min(height, Math.ceil(center+22*pxPerPoint));
  if (high <= low || to-from < 2) return null;
  // Estimate the local paper tone so lightly aged or tinted pages work too.
  const histogram = new Uint32Array(256);
  let count = 0;
  for (let row = low; row < high; row += 2) {
    for (let x = from; x < to; x += step) {
      histogram[rgba[4*(row*width+x)+1]]++; count++;
    }
  }
  let paper = 255, lighter = 0;
  while (paper > 0 && (lighter += histogram[paper]) < count*.25) paper--;
  const cutoff = paper - 36;
  const rows = new Uint16Array(high-low);
  let peak = 0;
  for (let row = low; row < high; row++) {
    let ink = 0;
    for (let x = from; x < to; x += step) {
      if (rgba[4*(row*width+x)+1] < cutoff) ink++;
    }
    rows[row-low] = ink; peak = Math.max(peak,ink);
  }
  const minInk = Math.max(1, Math.ceil((to-from)/step*.008), Math.round(peak*.05));
  const bridge = Math.max(1, Math.floor(pxPerPoint*.7));
  let best = null, bestDistance = Infinity, start = -1, last = -1;
  for (let row = low; row <= high; row++) {
    if (row < high && rows[row-low] >= minInk) {
      if (start < 0) start = row;
      last = row;
    } else if (start >= 0 && (row === high || row-last > bridge)) {
      const bandHeight = last-start+1;
      const distance = Math.abs((start+last+1)/2-center);
      if (bandHeight >= Math.max(3,2.5*pxPerPoint) && bandHeight <= 30*pxPerPoint &&
          distance <= bandHeight/2 + 2.5*pxPerPoint && distance < bestDistance) {
        best = { top:Math.max(0,(top+start-1)/pagePixels), bottom:Math.min(1,(top+last+2)/pagePixels) };
        bestDistance = distance;
      }
      start = -1;
    }
  }
  return best;
}
