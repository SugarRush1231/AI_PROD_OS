// 이미지 속 글자 읽기 (PaddleOCR PP-OCRv5 한국어 인식 + PP-OCRv3 글자 위치 찾기, ONNX)
// 브라우저(onnxruntime-web)와 Node 테스트(onnxruntime-node)에서 똑같이 돌도록 화면·캔버스에 기대지 않는 순수 계산만 둠.
// 앱(OcrKor.kt)도 같은 값으로 맞춤: 긴 변 960, 확률 0.3, 상자 점수 0.5, 넓힘 1.5, 같은 줄 합치기.
(() => {
'use strict';
const DET_LIMIT = 960, BIN = 0.3, BOX = 0.5, UNCLIP = 1.5, REC_H = 48, REC_MAX_W = 2000;

/** RGBA → 크기 바꾼 RGBA (양선형) */
function resizeRGBA(src, w, h, nw, nh) {
  const out = new Uint8ClampedArray(nw * nh * 4);
  const sx = w / nw, sy = h / nh;
  for (let y = 0; y < nh; y++) {
    const fy = Math.max(0, (y + 0.5) * sy - 0.5), y0 = Math.min(h - 1, Math.floor(fy)), y1 = Math.min(h - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < nw; x++) {
      const fx = Math.max(0, (x + 0.5) * sx - 0.5), x0 = Math.min(w - 1, Math.floor(fx)), x1 = Math.min(w - 1, x0 + 1), tx = fx - x0;
      const a = (y0 * w + x0) * 4, b = (y0 * w + x1) * 4, c = (y1 * w + x0) * 4, d = (y1 * w + x1) * 4, o = (y * nw + x) * 4;
      for (let k = 0; k < 3; k++) {
        out[o + k] = (src[a + k] * (1 - tx) + src[b + k] * tx) * (1 - ty) + (src[c + k] * (1 - tx) + src[d + k] * tx) * ty;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

/** 글자 위치 찾기 입력: 긴 변 960 이하, 32의 배수, BGR, ImageNet 평균·표준편차 */
function detInput(rgba, w, h) {
  const k = Math.min(1, DET_LIMIT / Math.max(w, h));
  const nw = Math.max(32, Math.round(w * k / 32) * 32), nh = Math.max(32, Math.round(h * k / 32) * 32);
  const px = resizeRGBA(rgba, w, h, nw, nh), plane = nw * nh, data = new Float32Array(3 * plane);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  for (let i = 0; i < plane; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    data[i] = (b / 255 - mean[0]) / std[0];
    data[plane + i] = (g / 255 - mean[1]) / std[1];
    data[2 * plane + i] = (r / 255 - mean[2]) / std[2];
  }
  return { data, dims: [1, 3, nh, nw], nw, nh };
}

/** 확률 지도 → 글자 줄 상자 (원본 좌표). 덩어리마다 상자, 넓히고, 같은 줄은 합침 */
function detBoxes(prob, nw, nh, w, h) {
  const n = nw * nh, raw = new Uint8Array(n), mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) raw[i] = prob[i] > BIN ? 1 : 0;
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {   // 2×2 팽창 (cv2.dilate와 같은 기준점)
    const i = y * nw + x;
    mask[i] = raw[i] | (x > 0 ? raw[i - 1] : 0) | (y > 0 ? raw[i - nw] : 0) | (x > 0 && y > 0 ? raw[i - nw - 1] : 0);
  }
  const label = new Int32Array(n), stack = new Int32Array(n), boxes = [];
  let next = 0;
  for (let s = 0; s < n; s++) {
    if (!mask[s] || label[s]) continue;
    next++; let top = 0; stack[top++] = s; label[s] = next;
    let x0 = nw, y0 = nh, x1 = -1, y1 = -1, sum = 0, cnt = 0;
    while (top) {
      const i = stack[--top], x = i % nw, y = (i - x) / nw;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      sum += prob[i]; cnt++;
      const nb = [x > 0 ? i - 1 : -1, x < nw - 1 ? i + 1 : -1, y > 0 ? i - nw : -1, y < nh - 1 ? i + nw : -1];
      for (const j of nb) if (j >= 0 && mask[j] && !label[j]) { label[j] = next; stack[top++] = j; }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (Math.min(bw, bh) < 3 || sum / cnt < BOX) continue;
    const d = bw * bh * UNCLIP / (2 * (bw + bh)), sx = w / nw, sy = h / nh;
    boxes.push([Math.max(0, (x0 - d) * sx), Math.max(0, (y0 - d) * sy), Math.min(w, (x0 + bw + d) * sx), Math.min(h, (y0 + bh + d) * sy), sum / cnt]);
  }
  return mergeLines(boxes);
}

/** 같은 줄(세로 60% 이상 겹침, 가로 간격이 글자 높이보다 작음)은 한 줄로 */
function mergeLines(boxes) {
  const out = [];
  for (const b of boxes.slice().sort((p, q) => p[0] - q[0])) {
    const o = out.find(o => {
      const ov = Math.min(o[3], b[3]) - Math.max(o[1], b[1]), hh = Math.min(o[3] - o[1], b[3] - b[1]);
      return hh > 0 && ov / hh > 0.6 && b[0] - o[2] < hh;
    });
    if (o) { o[0] = Math.min(o[0], b[0]); o[1] = Math.min(o[1], b[1]); o[2] = Math.max(o[2], b[2]); o[3] = Math.max(o[3], b[3]); o[4] = Math.max(o[4], b[4]); }
    else out.push(b.slice());
  }
  return out.sort((p, q) => p[1] - q[1] || p[0] - q[0]);
}

/** 글자 읽기 입력: 줄 상자를 잘라 높이 48로, BGR, (x/255-0.5)/0.5 */
function recInput(rgba, w, h, box) {
  const x1 = Math.floor(box[0]), y1 = Math.floor(box[1]), x2 = Math.floor(box[2]), y2 = Math.floor(box[3]);
  const cw = Math.max(1, x2 - x1), ch = Math.max(1, y2 - y1), crop = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y++) crop.set(rgba.subarray(((y1 + y) * w + x1) * 4, ((y1 + y) * w + x1 + cw) * 4), y * cw * 4);
  const nw = Math.max(16, Math.min(REC_MAX_W, Math.ceil(REC_H * cw / ch)));
  const px = resizeRGBA(crop, cw, ch, nw, REC_H), plane = nw * REC_H, data = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    data[i] = (px[i * 4 + 2] / 255 - 0.5) / 0.5;
    data[plane + i] = (px[i * 4 + 1] / 255 - 0.5) / 0.5;
    data[2 * plane + i] = (px[i * 4] / 255 - 0.5) / 0.5;
  }
  return { data, dims: [1, 3, REC_H, nw] };
}

/** CTC 풀기: 칸마다 가장 높은 글자, 연속 중복·빈칸(0) 제거. chars[0]=빈칸, 마지막=띄어쓰기 */
function ctcDecode(out, T, C, chars) {
  let text = '', prev = -1, conf = 0, cnt = 0;
  for (let t = 0; t < T; t++) {
    let best = 0, bv = -Infinity;
    for (let c = 0; c < C; c++) { const v = out[t * C + c]; if (v > bv) { bv = v; best = c; } }
    if (best !== prev && best !== 0) { text += chars[best] ?? ''; conf += bv; cnt++; }
    prev = best;
  }
  return { text: text.trim(), conf: cnt ? conf / cnt : 0 };
}

/** 사전 파일 → 글자 목록 (앞에 빈칸, 뒤에 띄어쓰기) */
function loadChars(dictText) {
  const lines = dictText.replace(/\r/g, '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return ['', ...lines, ' '];
}

/** 전체: run(kind, data, dims) → {data, dims} 를 받아 글자 줄 목록 [{text, conf, box:[0~1 비율]}] */
async function readText(rgba, w, h, run, chars, maxLines = 40) {
  const di = detInput(rgba, w, h);
  const prob = await run('det', di.data, di.dims);
  const boxes = detBoxes(prob.data, di.nw, di.nh, w, h).slice(0, maxLines);
  const lines = [];
  for (const b of boxes) {
    const ri = recInput(rgba, w, h, b);
    const out = await run('rec', ri.data, ri.dims);
    const { text, conf } = ctcDecode(out.data, out.dims[1], out.dims[2], chars);
    if (text && conf >= 0.5) lines.push({ text, conf: Math.round(conf * 100) / 100,
      box: [b[0] / w, b[1] / h, b[2] / w, b[3] / h].map(v => Math.round(v * 1000) / 1000) });
  }
  return lines;
}

const api = { readText, loadChars, detInput, detBoxes, recInput, ctcDecode, mergeLines, resizeRGBA };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else globalThis.OcrCore = api;
})();
