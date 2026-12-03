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
