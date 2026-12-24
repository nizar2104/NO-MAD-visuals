"""Bakes body.bin / brain.bin for the FIBER and SIGNAL scenes (needs numpy).

  python3 tools/bake_models.py body base.obj body.bin
  python3 tools/bake_models.py brain mni152_2009.mz3 brain.bin

Sources
  base.obj         MakeHuman base mesh, CC0 - github.com/makehumancommunity/makehuman  (makehuman/data/3dobjs)
  mni152_2009.mz3  Surface of the MNI ICBM152 average brain - github.com/neurolabusc/surf-ice  (sample)

Output: one 16-byte record per fibre, in random order so a page can draw only the first N:
  int16 x, y, z, light   position / SCALE, and how open to the light the spot is (folds and creases are low)
  int8  nx, ny, nz, 0    surface normal
  int8  tx, ty, tz, 0    direction the fibre is combed along
"""
import gzip, struct, sys
import numpy as np

SCALE = 2.0   # positions are stored as value / SCALE in int16; must match MODEL_SCALE in index.html
rng = np.random.default_rng(7)
unit = lambda v: v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)


def load_body(path):
    verts, faces, group = [], [], ''
    for line in open(path):
        p = line.split()
        if not p: continue
        if p[0] == 'v': verts.append([float(x) for x in p[1:4]])
        elif p[0] == 'g': group = p[1]
        elif p[0] == 'f' and group == 'body':
            i = [int(x.split('/')[0]) - 1 for x in p[1:]]
            faces += [[i[0], i[k], i[k + 1]] for k in range(1, len(i) - 1)]
    return np.array(verts), np.array(faces)


def load_brain(path):
    d = open(path, 'rb').read()
    if d[:2] == b'\x1f\x8b': d = gzip.decompress(d)
    magic, attr, nf, nv, skip = struct.unpack('<HHIII', d[:16])
    assert magic == 0x5A4D and attr & 3 == 3, 'not an mz3 mesh'
    f = np.frombuffer(d, '<i4', nf * 3, 16 + skip).reshape(-1, 3).astype(np.int64)
    v = np.frombuffer(d, '<f4', nv * 3, 16 + skip + nf * 12).reshape(-1, 3).astype(float)
    return np.stack([-v[:, 0], v[:, 2], v[:, 1]], 1), f          # MNI mm (z up, y front) -> y up, z front


def compact(v, f):
    used, inv = np.unique(f, return_inverse=True)
    return v[used], inv.reshape(-1, 3)


def normals(v, f):
    fn = np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])
    n = np.stack([np.bincount(f.ravel(), np.repeat(fn[:, a], 3), len(v)) for a in range(3)], 1)
    return unit(n), np.linalg.norm(fn, axis=1) / 2


def smoother(f, nv):
    e = np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]]); e = np.concatenate([e, e[:, ::-1]])
    deg = np.bincount(e[:, 0], minlength=nv)[:, None]
    def run(x, times):
        for _ in range(times):
            x = .5 * x + .5 * np.stack([np.bincount(e[:, 0], x[e[:, 1], a], nv) for a in range(x.shape[1])], 1) / deg
        return x
    return run


def openness(v, n, cells, dirs=180):
    """Share of directions, weighted by how much they face the surface, from which a vertex can be seen."""
    k = np.arange(dirs) + .5
    y, a = 1 - 2 * k / dirs, k * np.pi * (3 - 5 ** .5)
    r = np.sqrt(1 - y * y)
    seen = np.zeros(len(v)); total = np.full(len(v), 1e-9)
    size = np.ptp(v, axis=0).max() / cells
    for d in np.stack([np.cos(a) * r, y, np.sin(a) * r], 1):
        u = unit(np.cross(d, [.3, .9, .2])); w = np.cross(d, u)
        ij = np.floor(np.stack([v @ u, v @ w], 1) / size).astype(int); ij -= ij.min(0)
        cell = ij[:, 0] * (ij[:, 1].max() + 1) + ij[:, 1]
        depth = v @ d
        front = np.full(cell.max() + 1, -np.inf); np.maximum.at(front, cell, depth)
        face = np.maximum(n @ d, 0)
        seen += face * (depth > front[cell] - size * 2.5); total += face
    return seen / total


def sample(v, f, area, count):
    """Even coverage: one sample per equal slice of (weighted) surface area."""
    cum = np.cumsum(area)
    t = np.searchsorted(cum, (np.arange(count) + rng.random(count)) / count * cum[-1]).clip(0, len(f) - 1)
    a, b = rng.random(count), rng.random(count); flip = a + b > 1; a[flip], b[flip] = 1 - a[flip], 1 - b[flip]
    return t, np.stack([1 - a - b, a, b], 1)[:, :, None]


def write(path, p, light, n, t):
    order = rng.permutation(len(p)); rec = np.zeros(len(p), [('p', '<i2', 4), ('n', 'i1', 4), ('t', 'i1', 4)])
    assert np.abs(p).max() < SCALE
    rec['p'][:, :3] = np.round(p / SCALE * 32767); rec['p'][:, 3] = np.round(light.clip(0, 1) * 32767)
    rec['n'][:, :3] = np.round(unit(n) * 127); rec['t'][:, :3] = np.round(unit(t) * 127)
    rec[order].tofile(path); print(path, len(p), 'fibres', rec.nbytes // 1024, 'KB')


def bake_body(src, out, count=90000):
    v, f = compact(*load_body(src))
    v = (v - (v.max(0) + v.min(0)) / 2) * 3.4 / np.ptp(v[:, 1])
    n, area = normals(v, f)
    print('body', len(v), 'verts, size', np.ptp(v, axis=0).round(2))
    light = openness(v, n, 90)
    c = v[f].mean(1)
    detail = np.where(c[:, 1] > 1.2, 2.2, 1.0) * np.where(np.abs(c[:, 0]) > .75, 1.8, 1.0)   # face and hands need more fibres
    t, w = sample(v, f, area * detail, count)
    at = lambda x: (x[f[t]] * w).sum(1)
    down = np.array([0, -1., 0]) - n * (n @ [0, -1., 0])[:, None]                             # combed down the limbs
    write(out, at(v), at(light[:, None])[:, 0], at(n), at(unit(down + 1e-4)))


def bake_brain(src, out, count=140000):
    v, f = load_brain(src)
    v = (v - (v.max(0) + v.min(0)) / 2) * 2.6 / np.ptp(v, axis=0).max()
    n, area = normals(v, f)
    if (n * v).sum(1).mean() < 0: n = -n
    print('brain', len(v), 'verts, size', np.ptp(v, axis=0).round(2))
    smooth = smoother(f, len(v))
    open_ = openness(v, n, 160)
    depth = ((v - smooth(v, 60)) * n).sum(1); depth /= np.percentile(np.abs(depth), 95)       # + ridge, - fold
    light = smooth((open_ * (.62 + .38 * depth.clip(-1.5, 1)))[:, None], 1)[:, 0]
    # fibres run along the folds: across-fold direction = strongest change of depth, averaged over the neighbourhood
    d = smooth(depth[:, None], 2)[:, 0]
    e1, e2 = v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]]; fn = np.cross(e1, e2); a2 = (fn ** 2).sum(1)[:, None] + 1e-20
    g = ((d[f[:, 1]] - d[f[:, 0]])[:, None] * np.cross(e2, fn) + (d[f[:, 2]] - d[f[:, 0]])[:, None] * np.cross(fn, e1)) / a2
    m = np.einsum('ij,ik->ijk', g, g).reshape(-1, 9) * area[:, None]
    m = np.stack([np.bincount(f.ravel(), np.repeat(m[:, k], 3), len(v)) for k in range(9)], 1)
    across = np.linalg.eigh(smooth(m, 12).reshape(-1, 3, 3))[1][:, :, 2]
    along = unit(np.cross(n, across))
    keep = open_[f].mean(1) > .06                                                              # drop inner surfaces (ventricles)
    fk = f[keep]; print('outer faces', keep.mean().round(2))
    t, w = sample(v, fk, area[keep], count)
    at = lambda x: (x[fk[t]] * w).sum(1)
    corner = along[fk[t]]                                                                      # lines have no sign: align before blending
    corner *= np.where((corner * corner[:, :1]).sum(2, keepdims=True) < 0, -1, 1)
    write(out, at(v), at(light[:, None])[:, 0], at(n), (corner * w).sum(1))


if __name__ == '__main__':
    kind, src, out = sys.argv[1:4]
    {'body': bake_body, 'brain': bake_brain}[kind](src, out)
