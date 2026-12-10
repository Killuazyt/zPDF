import test from "node:test";
import assert from "node:assert/strict";
import { regionForDrag, selectedLines } from "../src/ocr-region.mjs";
import { correctionRows, joinOcrWords } from "../src/ocr-text.mjs";

const words = (text, y) => ({ words: [{ text, x: 20, y, width: 60, height: 4 }] });
const cached = { width: 100, height: 100, lines: [words("top", 40), words("middle", 49), words("bottom", 57)] };
const screen = { width: 600, height: 900 };

test("thin and reversed drags use only the selected OCR row at every rotation", () => {
  const drags = [
    [[.1,.51],[.9,.51]], [[.49,.1],[.49,.9]], [[.9,.49],[.1,.49]], [[.51,.9],[.51,.1]],
  ];
  for (const [i,points] of drags.entries()) {
    for (const [from,to] of [points,points.slice().reverse()]) {
      const { region } = regionForDrag(from,to,{rotation:i*90,screen,pageHeight:720,cached});
      assert.deepEqual(selectedLines(cached,region).flat().map(w=>w.text), ["middle"]);
    }
  }
});

test("a click does not start OCR and a drawn multiline rectangle keeps its limits", () => {
  const options = { rotation:0, screen, pageHeight:720 };
  assert.equal(regionForDrag([.1,.1],[.1,.1],options),null);
  const {region, preview} = regionForDrag([.1,.47],[.9,.64],options);
  assert.deepEqual(preview,region);
  assert.deepEqual(selectedLines(cached,region).flat().map(w=>w.text),["middle","bottom"]);
  const thin = regionForDrag([.1,.51],[.9,.51],options).region;
  assert(thin.height > 0 && thin.height < .025);
});

test("cold thin drags snap to the local printed row and ignore the facing column", () => {
  const width = 160, height = 300, rgba = new Uint8Array(width*height*4).fill(230);
  function row(left,right,top,bottom) {
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
      if (x%8 < 5) rgba[(y*width+x)*4+1] = 90;
    }
  }
  // Dense small print in the left column, with larger type offset in the right.
  row(10,70,133,141); row(10,70,147,155); row(10,70,161,169);
  row(88,148,139,163);
  const scan = { width, height, rgba, pagePixels:height, top:0 };
  const options = {rotation:0,screen:{width:320,height:600},pageHeight:150,scan};
  for (const [a,b] of [[[.07,.498],[.4,.506]],[[.4,.506],[.07,.498]]]) {
    const {region,preview} = regionForDrag(a,b,options);
    assert.equal(region.y,146/300);
    assert.equal(region.y+region.height,156/300);
    assert.deepEqual(region,preview);
  }
  const rectangle = regionForDrag([.07,.46],[.4,.55],options).region;
  assert.equal(rectangle.y,.46);
  assert.equal(rectangle.y+rectangle.height,.55);
});

test("a correction anchors only selected words and retains explicit spacing in corrected text", () => {
  const middle = [
    {text:"A",x:20,y:40,width:10,height:10},
    {text:"书",joinBefore:"",x:30,y:40,width:10,height:10},
    {text:"2025",joinBefore:" ",x:42,y:41,width:18,height:8},
  ];
  const page = {width:100,height:100};
  assert.equal(joinOcrWords(middle),"A书 2025");
  assert.deepEqual(correctionRows(page,[middle.slice(1),[]]),[
    {text:"书 2025",region:{x:.3,y:.4,width:.3,height:.1}},
  ]);
});
