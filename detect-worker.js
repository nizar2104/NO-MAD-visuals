// DETECT tracking, off the main thread so it can never stall the picture.
// In:  { frame: VideoFrame | ImageBitmap, t: ms }
// Out: { ready, tracking }  once, then one reply per frame:
//      { pose: [[x, y, visibility] × 33] | null, edge: { data, w, h } | null, box | null, blobs: [{ id, x, y, w, h, speed }], t, ms }
//      Positions and sizes are fractions of the picture. box is the person, or whatever moves when nobody is there.
// Everything runs from local files; no picture leaves the computer.
import { PoseLandmarker } from './vendor/mediapipe/vision_bundle.mjs';

const DIR = new URL('./vendor/mediapipe/', import.meta.url).href;
const SIDE = 256;                                   // longest side of the picture the model sees
const RANGE = 63;                                   // edge distance is kept up to this many model pixels
const canvas = new OffscreenCanvas(SIDE, SIDE), ctx = canvas.getContext('2d', { willReadFrequently: true });
let landmarker = null, lastT = 0, prev = null;

const started = PoseLandmarker.createFromOptions(
  { wasmLoaderPath: DIR + 'vision_wasm_module_internal.js', wasmBinaryPath: DIR + 'vision_wasm_module_internal.wasm' },
  { baseOptions: { modelAssetPath: DIR + 'pose_landmarker_lite.task', delegate: 'CPU' }, runningMode: 'VIDEO', numPoses: 1, outputSegmentationMasks: true },
).then(l => { landmarker = l; }, err => { console.error('Body tracking could not start; tracking blobs only.', err); })
  .then(() => postMessage({ ready: true, tracking: !!landmarker }));

// Person mask → signed distance to the outline (128 = on the outline, lower = inside), so the shader can draw it at any offset.
function edgeDistance(mask, w, h) {
  const d = new Float32Array(w * h).fill(1e3), at = (x, y) => mask[y * w + x];
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const m = at(x, y), inside = m > .5;
    if ((at(x - 1, y) > .5) === inside && (at(x + 1, y) > .5) === inside && (at(x, y - 1) > .5) === inside && (at(x, y + 1) > .5) === inside) continue;
    const slope = Math.hypot(at(x + 1, y) - at(x - 1, y), at(x, y + 1) - at(x, y - 1)) / 2;
    d[y * w + x] = Math.min(1, Math.abs(m - .5) / Math.max(slope, .05));
  }
  const D = Math.SQRT2;
  for (let y = 1; y < h; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x; d[i] = Math.min(d[i], d[i - 1] + 1, d[i - w] + 1, d[i - w - 1] + D, d[i - w + 1] + D);
  }
  for (let y = h - 2; y >= 0; y--) for (let x = w - 2; x > 0; x--) {
    const i = y * w + x; d[i] = Math.min(d[i], d[i + 1] + 1, d[i + w] + 1, d[i + w + 1] + D, d[i + w - 1] + D);
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = 128 + 2 * Math.min(RANGE, d[i]) * (mask[i] > .5 ? -1 : 1);
  return out;
}

// Blob tracker: patches that stand out from their surroundings or move. Each keeps its id while it stays in view.
const MAX_BLOBS = 64, REACH = 9, PATCH = 13;        // in model pixels: how far a blob may move between frames; how far a patch may reach from its first pixel
let blobs = [], nextId = 1, cutoff = 26;
function trackBlobs(w, h, edge) {
  const px = ctx.getImageData(0, 0, w, h).data, n = w * h, lum = new Float32Array(n), sum = new Float64Array((w + 1) * (h + 1));
  for (let y = 0, i = 0; y < h; y++) for (let x = 0, row = 0; x < w; x++, i++) {
    lum[i] = px[i * 4] * .3 + px[i * 4 + 1] * .59 + px[i * 4 + 2] * .11;
    row += lum[i]; sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row;
  }
  if (prev?.length !== n) { prev = lum; blobs = []; }
  const on = new Uint8Array(n), R = 9;
  let moved = 0, mx0 = w, mx1 = 0, my0 = h, my1 = 0;
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
    const x0 = Math.max(0, x - R), x1 = Math.min(w, x + R + 1), y0 = Math.max(0, y - R), y1 = Math.min(h, y + R + 1);
    const mean = (sum[y1 * (w + 1) + x1] - sum[y0 * (w + 1) + x1] - sum[y1 * (w + 1) + x0] + sum[y0 * (w + 1) + x0]) / ((x1 - x0) * (y1 - y0));
    const motion = Math.abs(lum[i] - prev[i]);
    if (motion > 22) { moved++; mx0 = Math.min(mx0, x); mx1 = Math.max(mx1, x); my0 = Math.min(my0, y); my1 = Math.max(my1, y); }
    on[i] = Math.abs(lum[i] - mean) + motion * .8 > cutoff ? 1 : 0;
  }
  prev = lum;
  const found = [], stack = [];
  for (let s = 0; s < n; s++) {                     // connected patches → boxes
    if (!on[s]) continue;
    const sx = s % w, sy = s / w | 0;
    let count = 0, x0 = w, x1 = 0, y0 = h, y1 = 0; on[s] = 0; stack.push(s);
    while (stack.length) {
      const i = stack.pop(), x = i % w, y = i / w | 0; count++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && x > sx - PATCH && on[i - 1]) { on[i - 1] = 0; stack.push(i - 1); }
      if (x < w - 1 && x < sx + PATCH && on[i + 1]) { on[i + 1] = 0; stack.push(i + 1); }
      if (y > 0 && on[i - w]) { on[i - w] = 0; stack.push(i - w); }
      if (y < h - 1 && y < sy + PATCH * 2 && on[i + w]) { on[i + w] = 0; stack.push(i + w); }
    }
    if (count < 4) continue;                        // specks
    const x = (x0 + x1 + 1) / 2, y = (y0 + y1 + 1) / 2, onBody = edge && edge.data[Math.min(edge.h - 1, y * edge.h / h | 0) * edge.w + Math.min(edge.w - 1, x * edge.w / w | 0)] < 132;
    found.push({ x, y, w: x1 - x0 + 1, h: y1 - y0 + 1, rank: Math.sqrt(count) * (onBody ? 3 : 1) });
  }
  cutoff = Math.min(60, Math.max(9, cutoff + (found.length > 100 ? 2 : found.length < 60 ? -2 : 0)));   // settles on a useful number in any light
  // same blob as last time? closest one within reach keeps its id
  const free = new Set(found), next = [];
  for (const b of blobs) {
    let best = null, bd = REACH;
    for (const f of free) { const d = Math.hypot(f.x - b.x, f.y - b.y); if (d < bd) { bd = d; best = f; } }
    if (best) { free.delete(best); next.push({ ...best, id: b.id, age: b.age + 1, speed: bd }); }
    else if (b.lost < 4) next.push({ ...b, lost: b.lost + 1, speed: 0 });    // flickers: hold it for a few frames
  }
  for (const f of next) f.lost ??= 0;
  for (const f of [...free].sort((a, b) => b.rank - a.rank).slice(0, Math.max(0, MAX_BLOBS - next.length))) next.push({ ...f, id: nextId++, age: 0, speed: 0, lost: 0 });
  blobs = next;
  return { blobs: blobs.filter(b => b.age > 1).map(b => ({ id: b.id, x: b.x / w, y: b.y / h, w: b.w / w, h: b.h / h, speed: b.speed / w })),
    motion: moved > n * .004 ? { x: mx0 / w, y: my0 / h, w: (mx1 - mx0 + 1) / w, h: (my1 - my0 + 1) / h } : null };
}

// Box around the person, from the outline map.
function bodyBox({ data, w, h }) {
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) if (data[i] < 126) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x: x0 / w, y: y0 / h, w: (x1 - x0 + 1) / w, h: (y1 - y0 + 1) / h };
}

onmessage = async ({ data: { frame, t } }) => {
  await started;
  const t0 = performance.now(), fw = frame.displayWidth || frame.width, fh = frame.displayHeight || frame.height, s = SIDE / Math.max(fw, fh);
  const w = Math.max(16, Math.round(fw * s)), h = Math.max(16, Math.round(fh * s));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  ctx.drawImage(frame, 0, 0, w, h); frame.close();
  let pose = null, edge = null;
  if (landmarker) {
    try {
      lastT = Math.max(lastT + 1, t);                // the model needs strictly rising timestamps
      const r = landmarker.detectForVideo(canvas, lastT), mask = r.segmentationMasks?.[0];
      if (r.landmarks[0]) {
        pose = r.landmarks[0].map(p => [p.x, p.y, p.visibility]);
        if (mask) edge = { data: edgeDistance(mask.getAsFloat32Array(), mask.width, mask.height), w: mask.width, h: mask.height };
      }
      r.close();
    } catch (err) { console.error('Body tracking stopped; tracking blobs only.', err); landmarker = null; }
  }
  const { blobs, motion } = trackBlobs(w, h, edge);
  postMessage({ t, pose, edge, blobs, box: (edge && bodyBox(edge)) || motion, ms: performance.now() - t0 }, edge ? [edge.data.buffer] : []);
};
