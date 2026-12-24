// Reads a 3D file (.obj .stl .glb .3mf) away from the page, so the picture never stops while a model loads.
// in:  { kind: 'body' | 'brain' | 'bust' | 'object', name, file: ArrayBuffer, n }
// out: { data: n fibres, cuts: for a bust, its level lines and its depth contours }  or  { error }
// Every reader returns a mesh { V: [x, y, z, …], I: [a, b, c, …] } with Y up and the front towards +Z.

const text = bytes => new TextDecoder().decode(bytes);
const mesh = () => ({ V: [], I: [] });

// Adds a part to a mesh, moved by a column-major 4×4 matrix.
function add(out, { V, I }, m) {
  const base = out.V.length / 3;
  for (let k = 0; k < V.length; k += 3) for (let r = 0; r < 3; r++) out.V.push(m[r] * V[k] + m[4 + r] * V[k + 1] + m[8 + r] * V[k + 2] + m[12 + r]);
  const mirrored = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]) < 0;
  for (let k = 0; k < I.length; k += 3) out.I.push(base + I[k], base + I[k + (mirrored ? 2 : 1)], base + I[k + (mirrored ? 1 : 2)]);   // a mirrored part would be inside out
}
const mul = (a, b) => Array.from({ length: 16 }, (_, i) => [0, 1, 2, 3].reduce((s, k) => s + a[k * 4 + i % 4] * b[(i >> 2) * 4 + k], 0));
const SAME = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const Z_UP = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1];      // printing formats stand on Z and face -Y

function obj(file) {
  const s = text(file), { V, I } = mesh();
  for (let i = 0, j; i < s.length; i = j + 1) {
    j = s.indexOf('\n', i); if (j < 0) j = s.length;
    const c0 = s.charCodeAt(i), c1 = s.charCodeAt(i + 1);
    if (c1 !== 32 && c1 !== 9) continue;
    if (c0 === 118) { const p = s.slice(i + 2, j).trim().split(/\s+/); V.push(+p[0], +p[1], +p[2]); }                     // "v "
    else if (c0 === 102) {                                                                                                  // "f "
      const nv = V.length / 3, f = s.slice(i + 2, j).trim().split(/\s+/).map(t => { const k = parseInt(t, 10); return k < 0 ? nv + k : k - 1; });
      for (let k = 1; k + 1 < f.length; k++) I.push(f[0], f[k], f[k + 1]);
    }
  }
  return { V, I };
}

function stl(file) {
  const d = new DataView(file), n = file.byteLength > 84 ? d.getUint32(80, true) : 0, V = [], out = mesh();
  if (n && 84 + n * 50 <= file.byteLength) {
    for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) V.push(d.getFloat32(96 + t * 50 + k * 4, true));
  } else for (const m of text(file).matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) V.push(+m[1], +m[2], +m[3]);
  add(out, { V, I: Array.from({ length: V.length / 3 }, (_, i) => i) }, Z_UP);
  return out;
}

const NUMBER = { 5120: ['getInt8', 1, 127], 5121: ['getUint8', 1, 255], 5122: ['getInt16', 2, 32767], 5123: ['getUint16', 2, 65535], 5125: ['getUint32', 4, 1], 5126: ['getFloat32', 4, 1] };
function glb(file) {
  const d = new DataView(file); let json, bin;
  if (file.byteLength < 20 || d.getUint32(0, true) !== 0x46546C67) throw new Error('this is not a GLB file');
  for (let o = 12; o + 8 <= file.byteLength; o += 8 + d.getUint32(o, true)) {
    const type = d.getUint32(o + 4, true);
    if (type === 0x4E4F534A) json = JSON.parse(text(new Uint8Array(file, o + 8, d.getUint32(o, true)))); else if (type === 0x004E4942) bin = o + 8;
  }
  if (json.extensionsRequired?.some(e => /draco|meshopt/i.test(e))) throw new Error('this GLB is compressed — export it again without compression');
  const read = (i, size) => {
    const a = json.accessors[i], v = json.bufferViews[a.bufferView], [get, bytes, max] = NUMBER[a.componentType], step = v.byteStride || size * bytes, at = bin + (v.byteOffset || 0) + (a.byteOffset || 0), out = [];
    for (let k = 0; k < a.count; k++) for (let c = 0; c < size; c++) { const x = d[get](at + k * step + c * bytes, true); out.push(a.normalized ? x / max : x); }
    return out;
  };
  const local = ({ matrix, translation: [x, y, z] = [0, 0, 0], rotation: [a, b, c, w] = [0, 0, 0, 1], scale: [i, j, k] = [1, 1, 1] }) => matrix ||
    [(1 - 2 * (b * b + c * c)) * i, 2 * (a * b + c * w) * i, 2 * (a * c - b * w) * i, 0, 2 * (a * b - c * w) * j, (1 - 2 * (a * a + c * c)) * j, 2 * (b * c + a * w) * j, 0,
      2 * (a * c + b * w) * k, 2 * (b * c - a * w) * k, (1 - 2 * (a * a + b * b)) * k, 0, x, y, z, 1];
  const out = mesh();
  const walk = (i, parent) => {
    const node = json.nodes[i], world = mul(parent, local(node));
    for (const p of json.meshes?.[node.mesh]?.primitives || []) {
      if ((p.mode ?? 4) !== 4) continue;                                                                                   // triangles only
      const V = read(p.attributes.POSITION, 3);
      add(out, { V, I: p.indices === undefined ? Array.from({ length: V.length / 3 }, (_, k) => k) : read(p.indices, 1) }, world);
    }
    for (const c of node.children || []) walk(c, world);
  };
  for (const root of json.scenes?.[json.scene || 0]?.nodes || []) walk(root, SAME);
  return out;
}

// name → text of the files in a zip whose name ends with `ending`
async function unzip(file, ending) {
  const d = new DataView(file), out = {}; let end = file.byteLength - 22;
  while (end >= 0 && d.getUint32(end, true) !== 0x06054B50) end--;
  if (end < 0) throw new Error('this is not a 3MF file');
  for (let o = d.getUint32(end + 16, true), left = d.getUint16(end + 10, true); left--;) {
    const packed = d.getUint16(o + 10, true) === 8, size = d.getUint32(o + 20, true), len = d.getUint16(o + 28, true), at = d.getUint32(o + 42, true);
    const name = text(new Uint8Array(file, o + 46, len)), data = new Uint8Array(file, at + 30 + d.getUint16(at + 26, true) + d.getUint16(at + 28, true), size);
    if (name.endsWith(ending)) out['/' + name] = await new Response(packed ? new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')) : data).text();
    o += 46 + len + d.getUint16(o + 30, true) + d.getUint16(o + 32, true);
  }
  return out;
}
async function threeMF(file) {
  const files = await unzip(file, '.model'), out = mesh(), objects = {};
  const X = /\bx="([^"]*)"/, Y = /\by="([^"]*)"/, Z = /\bz="([^"]*)"/, A = /\bv1="(\d+)"/, B = /\bv2="(\d+)"/, C = /\bv3="(\d+)"/;
  const part = (tag, path) => {                // <item> or <component>: which object, and where
    const t = tag.match(/transform="([^"]*)"/)?.[1].trim().split(/\s+/).map(Number);
    return { key: (tag.match(/path="([^"]*)"/)?.[1] || path) + '#' + tag.match(/objectid="(\d+)"/)[1], m: t ? [t[0], t[1], t[2], 0, t[3], t[4], t[5], 0, t[6], t[7], t[8], 0, t[9], t[10], t[11], 1] : SAME };
  };
  const items = [];
  for (const path in files) {
    for (const [, head, body] of files[path].matchAll(/<object\s([^>]*)>([\s\S]*?)<\/object>/g)) {
      const { V, I } = mesh();
      for (const [t] of body.matchAll(/<vertex\s[^>]*>/g)) V.push(+t.match(X)[1], +t.match(Y)[1], +t.match(Z)[1]);
      for (const [t] of body.matchAll(/<triangle\s[^>]*>/g)) I.push(+t.match(A)[1], +t.match(B)[1], +t.match(C)[1]);
      objects[path + '#' + head.match(/\bid="(\d+)"/)[1]] = { V, I, parts: [...body.matchAll(/<component\s[^>]*>/g)].map(([t]) => part(t, path)) };
    }
    for (const [t] of files[path].matchAll(/<item\s[^>]*>/g)) items.push(part(t, path));
  }
  const place = ({ key, m }, parent, depth) => {
    const o = objects[key], world = mul(parent, m); if (!o || depth > 8) return;
    add(out, o, world); for (const p of o.parts) place(p, world, depth + 1);
  };
  for (const item of items) place(item, Z_UP, 0);
  return out;
}

// Centred, longest side `to` units. A body stands on its longest side; everything else keeps its own up.
function fit({ V: raw, I }, to, stand) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], V = new Float32Array(raw.length);
  for (let k = 0; k < raw.length; k++) { lo[k % 3] = Math.min(lo[k % 3], raw[k]); hi[k % 3] = Math.max(hi[k % 3], raw[k]); }
  const e = lo.map((v, a) => hi[a] - v), long = Math.max(...e), axes = !stand || e[1] === long ? [0, 1, 2] : e[2] === long ? [0, 2, 1] : [1, 0, 2];
  for (let k = 0; k < V.length; k++) { const a = axes[k % 3]; V[k] = (raw[k - k % 3 + a] - (lo[a] + hi[a]) / 2) * to / long; }
  const N = new Float32Array(I.length), upTo = new Float64Array(I.length / 3); let area = 0, volume = 0;       // normal and running total of the area per triangle
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    const ux = V[b] - V[a], uy = V[b + 1] - V[a + 1], uz = V[b + 2] - V[a + 2], vx = V[c] - V[a], vy = V[c + 1] - V[a + 1], vz = V[c + 2] - V[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z);
    area += l / 2; upTo[t / 3] = area; volume += V[a] * x + V[a + 1] * y + V[a + 2] * z;
    N[t] = x / l || 0; N[t + 1] = y / l || 0; N[t + 2] = z / l || 0;
  }
  if (!(area > 0)) throw new Error('no surface found in this file');
  if (volume < 0) for (let k = 0; k < N.length; k++) N[k] = -N[k];                                                // the file is inside out
  return { V, I, N, upTo, area, tall: e[axes[1]] * to / long / 2 };
}

// Everything is sent as the 16-byte records of body.bin / brain.bin (layout: tools/bake_models.py):
// int16 x, y, z, w — int8 normal, height (-1 bottom … 1 top) — int8 comb direction, 0
const SCALE = 2, STRIDE = 16;                   // as MODEL_SCALE and MODEL_STRIDE in index.html
const byte = x => Math.round(x * 127);
function records(n) {
  const out = new ArrayBuffer(n * STRIDE), i16 = new Int16Array(out), i8 = new Int8Array(out);
  return { out, put(i, x, y, z, w, nx, ny, nz, height) {
    let k = i * 8; i16[k++] = Math.round(x / SCALE * 32767); i16[k++] = Math.round(y / SCALE * 32767); i16[k++] = Math.round(z / SCALE * 32767); i16[k] = Math.round(w * 32767);
    const l = Math.hypot(nx * ny, ny * ny - 1, nz * ny) || 1; k = i * STRIDE + 8;                                 // combed downwards along the surface
    i8[k++] = byte(nx); i8[k++] = byte(ny); i8[k++] = byte(nz); i8[k++] = byte(height); i8[k++] = byte(nx * ny / l); i8[k++] = byte((ny * ny - 1) / l); i8[k] = byte(nz * ny / l);
  } };
}

// n fibres spread evenly over the surface; w = 1: open to the light
function sample({ V, I, N, upTo, area, tall }, n) {
  const { out, put } = records(n);
  for (let s = 0; s < n; s++) {
    let lo = 0, hi = upTo.length - 1; const r = Math.random() * area;
    while (lo < hi) { const m = (lo + hi) >> 1; if (upTo[m] < r) lo = m + 1; else hi = m; }
    const t = lo * 3, a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    let u = Math.random(), v = Math.random(); if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const at = k => V[a + k] + (V[b + k] - V[a + k]) * u + (V[c + k] - V[a + k]) * v, y = at(1);
    put(s, at(0), y, at(2), 1, N[t], N[t + 1], N[t + 2], y / tall);
  }
  return out;
}

// Lines where planes across `axis` cut the surface, two records per line; w = place of the cut, 0–1
function slice({ V, I, N, tall }, levels, axis) {
  let lo = Infinity, hi = -Infinity; for (let k = axis; k < V.length; k += 3) { lo = Math.min(lo, V[k]); hi = Math.max(hi, V[k]); }
  const step = (hi - lo) / levels, ends = [], from = [];
  for (let t = 0; t < I.length; t += 3) {
    const tri = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3], h = tri.map(i => V[i + axis]);
    const last = Math.floor((Math.max(...h) - lo) / step - .5);
    for (let k = Math.ceil((Math.min(...h) - lo) / step - .5); k <= last; k++) {
      const plane = lo + (k + .5) * step, start = ends.length;
      for (let e = 0; e < 3; e++) {
        const p = tri[e], q = tri[(e + 1) % 3], hp = V[p + axis] - plane, hq = V[q + axis] - plane; if (hp * hq >= 0) continue;
        const f = hp / (hp - hq); for (let a = 0; a < 3; a++) ends.push(V[p + a] + (V[q + a] - V[p + a]) * f);
      }
      if (ends.length - start === 6) from.push(t, (k + .5) / levels); else ends.length = start;
    }
  }
  const { out, put } = records(ends.length / 3);
  for (let i = 0; i < ends.length / 3; i++) {
    const line = i >> 1, t = from[line * 2], height = (ends[line * 6 + 1] + ends[line * 6 + 4]) / 2 / tall;     // both ends share it, so a line never spans two slabs
    put(i, ends[i * 3], ends[i * 3 + 1], ends[i * 3 + 2], from[line * 2 + 1], N[t], N[t + 1], N[t + 2], height);
  }
  return out;
}

const READERS = new Map([['obj', obj], ['stl', stl], ['glb', glb], ['3mf', threeMF]]);
onmessage = async ({ data: { kind, name, file, n } }) => {
  try {
    const read = READERS.get(name.split('.').pop().toLowerCase()); if (!read) throw new Error('use an .obj, .stl, .glb or .3mf file');
    const m = fit(await read(file), kind === 'body' ? 3.4 : 2.4, kind === 'body');
    const data = sample(m, n), cuts = kind === 'bust' ? [slice(m, 130, 1), slice(m, 90, 2)] : [];
    postMessage({ data, cuts }, [data, ...cuts]);
  } catch (e) { postMessage({ error: e.message }); }
};
