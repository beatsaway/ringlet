// Ringlet — geometry baking.
//
// Pure module (no DOM / WebGL): imported by the chunk Web Workers and by the
// main thread at startup for the small static meshes. Everything here is a
// deterministic function of chunk coordinates, so a chunk baked on any worker
// is identical to one baked on any other.

import { CFG, HALF } from './config.js';
import {
  heightAt, normalAt, colorAt, forestAt, moistureAt, vnoise,
  generateBeacons, smoothstep, clamp, lerp,
} from './world.js';

const TAU = Math.PI * 2;
const SEED = CFG.seed | 0;
const BEACONS = generateBeacons();

// Safer to normalize the sun direction to a unit vector for the baked foliage light.
const rawSun = CFG.sunDir;
const SUN_LEN = Math.hypot(rawSun[0], rawSun[1], rawSun[2]) || 1;
const SUN = [rawSun[0] / SUN_LEN, rawSun[1] / SUN_LEN, rawSun[2] / SUN_LEN];
const SUN_LEN_XZ = Math.hypot(SUN[0], SUN[2]) || 1;
const SUN_XZ = [SUN[0] / SUN_LEN_XZ, SUN[2] / SUN_LEN_XZ];

function hash2(a, b) {
  const h = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
  return h - Math.floor(h);
}

// Stride of an instance record (floats): [x,y,z,scale,  yaw,stretch,sway,seed,  tintR,tintG,tintB,emissive]
export const INSTANCE_FLOATS = 12;

// ---------------------------------------------------------------- helpers ---

function rand(ix, iz, k) {
  let h = Math.imul((ix | 0) + 0x9e37, 0x85ebca6b) ^ Math.imul((iz | 0) + 0x7f4a, 0xc2b2ae35)
        ^ Math.imul((k | 0) + 0x165667b1, 0x27d4eb2f) ^ SEED;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

class MeshBuilder {
  constructor() { this.v = []; this.i = []; this.n = 0; }
  vert(x, y, z, nx, ny, nz, r, g, b, glow = 0) {
    this.v.push(x, y, z, nx, ny, nz, r, g, b, glow);
    return this.n++;
  }
  tri(a, b, c) { this.i.push(a, b, c); }
  quad(a, b, c, d) { this.i.push(a, b, c, a, c, d); }
  finish() {
    return {
      vertices: new Float32Array(this.v),
      indices: new Uint16Array(this.i),
      indexCount: this.i.length,
      vertexCount: this.n,
    };
  }
}

class InstanceList {
  constructor() { this.data = new Float32Array(INSTANCE_FLOATS * 64); this.n = 0; }
  push(x, y, z, scale, yaw, stretch, sway, seed, tr, tg, tb, em) {
    if ((this.n + 1) * INSTANCE_FLOATS > this.data.length) {
      const bigger = new Float32Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    const d = this.data, o = this.n * INSTANCE_FLOATS;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = scale;
    d[o + 4] = yaw; d[o + 5] = stretch; d[o + 6] = sway; d[o + 7] = seed;
    d[o + 8] = tr; d[o + 9] = tg; d[o + 10] = tb; d[o + 11] = em;
    this.n++;
  }
  finish() { return this.data.slice(0, this.n * INSTANCE_FLOATS); }
}

// ---------------------------------------------------------- mesh primitives --

// Surface of revolution around a vertical axis. Profile = [[y, radius, shade], ...]
function lathe(m, cx, cz, profile, sides, r, g, b, glow = 0) {
  for (let s = 0; s < profile.length - 1; s++) {
    const [y0, r0, sh0] = profile[s];
    const [y1, r1, sh1] = profile[s + 1];
    const dy = y1 - y0, dr = r0 - r1;
    for (let i = 0; i < sides; i++) {
      const a0 = (i / sides) * TAU, a1 = ((i + 1) / sides) * TAU;
      const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
      // Outward normal: radial * dy + up * (r0 - r1)
      let n0x = c0 * dy, n0y = dr, n0z = s0 * dy;
      let l = Math.hypot(n0x, n0y, n0z) || 1; n0x /= l; n0y /= l; n0z /= l;
      let n1x = c1 * dy, n1y = dr, n1z = s1 * dy;
      l = Math.hypot(n1x, n1y, n1z) || 1; n1x /= l; n1y /= l; n1z /= l;
      const a = m.vert(cx + c0 * r0, y0, cz + s0 * r0, n0x, n0y, n0z, r * sh0, g * sh0, b * sh0, glow);
      const bb = m.vert(cx + c1 * r0, y0, cz + s1 * r0, n1x, n1y, n1z, r * sh0, g * sh0, b * sh0, glow);
      const c = m.vert(cx + c1 * r1, y1, cz + s1 * r1, n1x, n1y, n1z, r * sh1, g * sh1, b * sh1, glow);
      const d = m.vert(cx + c0 * r1, y1, cz + s0 * r1, n0x, n0y, n0z, r * sh1, g * sh1, b * sh1, glow);
      m.quad(a, bb, c, d);
    }
  }
}

function disc(m, cx, y, cz, radius, sides, r, g, b, up = true, glow = 0) {
  const ny = up ? 1 : -1;
  const center = m.vert(cx, y, cz, 0, ny, 0, r, g, b, glow);
  const ring = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * TAU;
    ring.push(m.vert(cx + Math.cos(a) * radius, y, cz + Math.sin(a) * radius, 0, ny, 0, r, g, b, glow));
  }
  for (let i = 0; i < sides; i++) {
    const a = ring[i], b = ring[(i + 1) % sides];
    if (up) m.tri(center, b, a); else m.tri(center, a, b);
  }
}

// Tapered tube swept along a polyline. pts = [[x, y, z, radius], ...].
// Used for bending trunks and boughs with a root flare (inspired by the
// lofted limbs in the reference project, minus the heavy implicit-union field).
function tube(m, pts, sides, colFn, glow = 0, capTop = false) {
  const rings = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const q0 = pts[Math.max(0, i - 1)], q1 = pts[Math.min(n - 1, i + 1)];
    let tx = q1[0] - q0[0], ty = q1[1] - q0[1], tz = q1[2] - q0[2];
    const tl = Math.hypot(tx, ty, tz) || 1; tx /= tl; ty /= tl; tz /= tl;
    // horizontal side vector perpendicular to the tangent (cross(t, up))
    let sx = tz, sz = -tx;
    const sl = Math.hypot(sx, sz);
    if (sl < 1e-4) { sx = 1; sz = 0; } else { sx /= sl; sz /= sl; }
    // binormal = cross(tangent, side)
    const bx = ty * sz, by = tz * sx - tx * sz, bz = -ty * sx;
    const t = i / (n - 1);
    const ring = [];
    for (let k = 0; k < sides; k++) {
      const a = (k / sides) * TAU;
      const ca = Math.cos(a), sa = Math.sin(a);
      const nx = sx * ca + bx * sa, ny = by * sa, nz = sz * ca + bz * sa;
      const col = colFn(t, a, i);
      ring.push(m.vert(p[0] + nx * p[3], p[1] + ny * p[3], p[2] + nz * p[3],
        nx, ny, nz, col[0], col[1], col[2], glow));
    }
    rings.push(ring);
  }
  for (let i = 0; i < n - 1; i++) for (let k = 0; k < sides; k++) {
    const k1 = (k + 1) % sides;
    m.quad(rings[i][k], rings[i][k1], rings[i + 1][k1], rings[i + 1][k]);
  }
  if (capTop) {
    const p = pts[n - 1];
    const col = colFn(1, 0, n - 1);
    const tip = m.vert(p[0], p[1] + 0.03, p[2], 0, 1, 0, col[0], col[1], col[2], glow);
    const ring = rings[n - 1];
    for (let k = 0; k < sides; k++) m.tri(ring[k], ring[(k + 1) % sides], tip);
  }
}

// A jagged leaf clump for broadleaf crowns. Compared with a plain ellipsoid:
//  - poles are capped with fans instead of degenerate quads (fewer tris);
//  - vertices are pushed in/out by a per-vertex hash for a ragged silhouette;
//  - normals blend the surface normal with the direction from the crown
//    centre, so the whole crown shades like one soft sunlit volume;
//  - colour is baked from height + sun direction (cool dark underside,
//    warm sunlit upper side) and the shade says "foliage" for the shader.
function clump(m, cx, cy, cz, rx, ry, rz, lonN, latN, top, bottom, seed, jitter, crown, crownMix = 0.70) {
  const sun = SUN;
  const mk = (lat, lon, iv, iu) => {
    const cl = Math.cos(lat), sl = Math.sin(lat);
    const j = 1 + jitter * (hash2(seed * 5.13 + iu * 1.37, iv * 2.29 + 0.5) * 2 - 1);
    const ex = cl * Math.cos(lon), ey = sl, ez = cl * Math.sin(lon);
    const px = cx + ex * rx * j, py = cy + ey * ry * j, pz = cz + ez * rz * j;
    // ellipsoid normal + crown-relative normal
    let gx = ex / rx, gy = ey / ry, gz = ez / rz;
    const gl = Math.hypot(gx, gy, gz) || 1; gx /= gl; gy /= gl; gz /= gl;
    let kx = px - crown[0], ky = (py - crown[1]) * 0.8, kz = pz - crown[2];
    const kl = Math.hypot(kx, ky, kz) || 1; kx /= kl; ky /= kl; kz /= kl;
    let nx = gx * (1 - crownMix) + kx * crownMix;
    let ny = gy * (1 - crownMix) + ky * crownMix + 0.14;
    let nz = gz * (1 - crownMix) + kz * crownMix;
    const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
    const vy = clamp(0.5 + 0.5 * ey, 0, 1);
    const lit = clamp(0.5 + 0.5 * (nx * sun[0] + ny * sun[1] + nz * sun[2]), 0, 1);
    const t = clamp(0.05 + 0.45 * vy + 0.50 * lit, 0, 1);
    const lf = 0.88 + 0.22 * lit;
    const r = lerp(bottom[0], top[0], t) * lf + lit * 0.03 * top[0];
    const g = lerp(bottom[1], top[1], t) * lf;
    const b = lerp(bottom[2], top[2], t) * lf * (1 - 0.10 * lit);
    return m.vert(px, py, pz, nx, ny, nz, r, g, b, 1);
  };

  const rings = [];
  for (let iv = 1; iv < latN; iv++) {
    const lat = -Math.PI * 0.5 + (iv / latN) * Math.PI;
    const row = [];
    for (let iu = 0; iu < lonN; iu++) row.push(mk(lat, (iu / lonN) * TAU, iv, iu));
    rings.push(row);
  }
  // bottom & top poles
  const bot = mk(-Math.PI * 0.5, 0, 0, 0);
  const topV = mk(Math.PI * 0.5, 0, latN, 0);
  const r0 = rings[0], r1 = rings[1 % rings.length];
  for (let iu = 0; iu < lonN; iu++) {
    m.tri(bot, r0[(iu + 1) % lonN], r0[iu]);
    m.tri(topV, r1[iu], r1[(iu + 1) % lonN]);
  }
  for (let iv = 0; iv < rings.length - 1; iv++) {
    const a = rings[iv], b = rings[iv + 1];
    for (let iu = 0; iu < lonN; iu++) {
      const i1 = (iu + 1) % lonN;
      m.quad(a[iu], a[i1], b[i1], b[iu]);
    }
  }
}

// One ragged, drooping whorl of conifer boughs: alternating long branch tips
// and tucked-in notches around a rim, fanned to an apex offset from the axis.
// Painterly baked lighting: tips catch warm sun, gaps stay dark and cool.
function coniferTier(m, cx, cy, cz, radius, apexY, tips, phase, seed, cLow, cHigh, droop) {
  const rimN = tips * 2;
  const rim = [];
  const apexOX = Math.sin(phase * 1.9 + seed) * radius * 0.08;
  const apexOZ = Math.cos(phase * 2.3 + seed * 1.3) * radius * 0.08;
  for (let k = 0; k < rimN; k++) {
    const a = phase + (k / rimN) * TAU;
    const isTip = (k & 1) === 0;
    const h1 = hash2(seed + k * 0.73, 1.7);
    const h2 = hash2(seed * 1.37 + 5.0, k + 17);
    const r = radius * (isTip ? 0.88 + 0.26 * h1 : 0.52 + 0.16 * h2);
    const y = cy + (isTip ? -droop * (0.55 + 0.60 * h2) : 0.10 + 0.13 * h1);
    const ca = Math.cos(a), sa = Math.sin(a);
    // Outward-and-up normal; notches face up more than tips.
    let nx = ca * 0.72, ny = isTip ? 0.69 : 0.84, nz = sa * 0.72;
    const nl = Math.hypot(nx, ny, nz); nx /= nl; ny /= nl; nz /= nl;
    const sunLit = 0.5 + 0.5 * (ca * SUN_XZ[0] + sa * SUN_XZ[1]);
    const t = clamp(0.10 + 0.58 * h1 * (isTip ? 1 : 0.42) + 0.32 * sunLit - (isTip ? 0 : 0.10), 0, 1);
    const sh = isTip ? 0.94 + 0.16 * h1 : 0.74;
    rim.push(m.vert(
      cx + ca * r, y, cz + sa * r, nx, ny, nz,
      lerp(cLow[0], cHigh[0], t) * sh,
      lerp(cLow[1], cHigh[1], t) * sh,
      lerp(cLow[2], cHigh[2], t) * sh, 1
    ));
  }
  const ap = m.vert(cx + apexOX, apexY, cz + apexOZ, 0, 1, 0, cHigh[0] * 1.05, cHigh[1] * 1.05, cHigh[2] * 1.05, 1);
  for (let k = 0; k < rimN; k++) m.tri(rim[k], rim[(k + 1) % rimN], ap);
}

// Low-poly sphere / ellipsoid blob, optionally jittered (rocks).
function blob(m, cx, cy, cz, rx, ry, rz, lonN, latN, top, bottom, seed, jitter = 0, glow = 0) {
  const ring = [];
  for (let iv = 0; iv <= latN; iv++) {
    const v = iv / latN, lat = -Math.PI / 2 + v * Math.PI;
    const cl = Math.cos(lat), sl = Math.sin(lat);
    const row = [];
    for (let iu = 0; iu <= lonN; iu++) {
      const lon = (iu / lonN) * TAU;
      let j = 1;
      if (jitter) {
        const key = Math.sin((iu % lonN) * 12.9898 + iv * 78.233 + seed * 3.71) * 43758.5453;
        j = 1 + jitter * ((key - Math.floor(key)) * 2 - 1);
      }
      const px = cl * Math.cos(lon) * rx * j, py = sl * ry * j, pz = cl * Math.sin(lon) * rz * j;
      let nx = cl * Math.cos(lon) / rx, ny = sl / ry, nz = cl * Math.sin(lon) / rz;
      const nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
      const t = clamp(0.5 + 0.5 * Math.sin(lat), 0, 1);
      const r = lerp(bottom[0], top[0], t), g = lerp(bottom[1], top[1], t), b = lerp(bottom[2], top[2], t);
      row.push({ x: cx + px, y: cy + py, z: cz + pz, nx, ny, nz, r, g, b });
    }
    ring.push(row);
  }
  for (let iv = 0; iv < latN; iv++) for (let iu = 0; iu < lonN; iu++) {
    const p00 = ring[iv][iu], p10 = ring[iv][iu + 1], p11 = ring[iv + 1][iu + 1], p01 = ring[iv + 1][iu];
    const a = m.vert(p00.x, p00.y, p00.z, p00.nx, p00.ny, p00.nz, p00.r, p00.g, p00.b, glow);
    const b = m.vert(p10.x, p10.y, p10.z, p10.nx, p10.ny, p10.nz, p10.r, p10.g, p10.b, glow);
    const c = m.vert(p11.x, p11.y, p11.z, p11.nx, p11.ny, p11.nz, p11.r, p11.g, p11.b, glow);
    const d = m.vert(p01.x, p01.y, p01.z, p01.nx, p01.ny, p01.nz, p01.r, p01.g, p01.b, glow);
    m.tri(a, b, c);
    m.tri(a, c, d);
  }
}

// ----------------------------------------------------------- static meshes ---

// Bark colour for lofted trunks: base darker, crown end lighter, with a
// little lengthwise striping around the ring.
const BARK_D = [0.26, 0.175, 0.115], BARK_L = [0.43, 0.31, 0.21];
function barkCol(t, a) {
  const s = 0.86 + 0.20 * Math.sin(a * 3 + t * 7.0);
  return [lerp(BARK_D[0], BARK_L[0], t) * s, lerp(BARK_D[1], BARK_L[1], t) * s, lerp(BARK_D[2], BARK_L[2], t) * s];
}

// Tall layered conifer (~80 tris): flared, gently bent trunk under five
// ragged whorls of drooping boughs (alternating tips and notches).
function makePine() {
  const m = new MeshBuilder();
  tube(m, [
    [0, 0, 0, 0.42], [0.06, 0.80, 0.03, 0.26], [-0.04, 2.60, 0.05, 0.17], [0.0, 5.0, 0.0, 0.05],
  ], 5, barkCol);
  const tiers = [
    [1.35, 2.25, 2.70, 0.34],
    [2.55, 1.86, 2.55, 0.32],
    [3.65, 1.46, 2.35, 0.30],
    [4.60, 1.06, 2.15, 0.28],
    [5.50, 0.64, 1.65, 0.24],
  ];
  for (let i = 0; i < tiers.length; i++) {
    const [y0, R, h, droop] = tiers[i];
    const t = i / (tiers.length - 1);
    const cLow = [lerp(0.045, 0.075, t), lerp(0.125, 0.185, t), lerp(0.080, 0.085, t)];
    const cHigh = [lerp(0.17, 0.29, t), lerp(0.36, 0.50, t), lerp(0.18, 0.20, t)];
    coniferTier(m, 0, y0, 0, R, y0 + h, 5, 0.4 + i * 1.37, i * 3.1 + 0.7, cLow, cHigh, droop);
  }
  return m.finish();
}

// Slender blue-green fir (~72 tris): narrow spire of six short whorls on a
// thin straight trunk, for higher and drier ground.
function makeFir() {
  const m = new MeshBuilder();
  tube(m, [
    [0, 0, 0, 0.32], [0, 2.0, 0, 0.17], [0, 4.8, 0, 0.09], [0, 8.0, 0, 0.03],
  ], 4, barkCol);
  const N = 6;
  for (let i = 0; i < N; i++) {
    const t = i / (N - 1);
    const y0 = 1.05 + 5.45 * t;
    const R = 1.42 * (1 - 0.80 * t);
    const h = 2.45 - 0.85 * t;
    const cLow = [lerp(0.035, 0.05, t), lerp(0.095, 0.13, t), lerp(0.085, 0.10, t)];
    const cHigh = [lerp(0.12, 0.19, t), lerp(0.30, 0.40, t), lerp(0.25, 0.30, t)];
    coniferTier(m, 0, y0, 0, R, y0 + h, 4, 0.9 + i * 1.71, i * 2.3 + 1.9, cLow, cHigh, 0.26);
  }
  return m.finish();
}

// Rounded broadleaf (~174 tris): bent trunk forking into two visible boughs,
// carrying six irregular leaf clumps. Clumps are shaded as one crown volume.
function makeBroadleaf() {
  const m = new MeshBuilder();
  tube(m, [
    [0, 0, 0, 0.40], [0.06, 0.95, 0.04, 0.27], [-0.05, 1.95, 0.07, 0.21], [0.04, 2.95, 0.0, 0.16],
  ], 5, barkCol);
  tube(m, [[0.02, 2.55, 0.02, 0.13], [0.55, 3.45, 0.16, 0.09], [1.05, 4.35, 0.32, 0.05]], 3, barkCol);
  tube(m, [[-0.02, 2.75, 0.03, 0.12], [-0.48, 3.55, -0.14, 0.085], [-0.95, 4.45, -0.36, 0.045]], 3, barkCol);
  const top = [0.31, 0.55, 0.21], bot = [0.065, 0.185, 0.085];
  const crown = [0.05, 5.05, 0.0];
  const lumps = [
    [0.08, 5.30, -0.05, 2.05, 1.65, 1.95, 1.0],
    [-1.35, 4.55, -0.45, 1.48, 1.25, 1.45, 2.0],
    [1.42, 4.65, 0.42, 1.50, 1.30, 1.42, 3.0],
    [0.38, 4.35, 1.28, 1.35, 1.10, 1.25, 4.0],
    [-0.45, 4.48, -1.32, 1.40, 1.15, 1.25, 5.0],
    [0.45, 6.10, 0.28, 1.25, 1.05, 1.25, 6.0],
  ];
  for (const L of lumps) clump(m, L[0], L[1], L[2], L[3], L[4], L[5], 5, 3, top, bot, L[6], 0.17, crown);
  return m.finish();
}

// Wide old oak (~206 tris): thick flared trunk, three spreading boughs and
// seven lower, wider leaf clumps with a deeper green and golden top.
function makeOak() {
  const m = new MeshBuilder();
  tube(m, [
    [0, 0, 0, 0.58], [0.10, 0.78, 0.05, 0.38], [-0.03, 1.62, 0.02, 0.29], [0.12, 2.40, 0.0, 0.24],
  ], 5, barkCol);
  tube(m, [[0.02, 1.95, 0.0, 0.21], [-0.72, 2.95, -0.14, 0.13], [-1.55, 3.75, -0.30, 0.06]], 3, barkCol);
  tube(m, [[0.04, 2.05, 0.02, 0.20], [0.78, 3.02, 0.12, 0.125], [1.60, 3.85, 0.26, 0.055]], 3, barkCol);
  tube(m, [[0.06, 2.20, 0.0, 0.17], [0.05, 3.10, -0.70, 0.10], [-0.25, 3.95, -1.35, 0.05]], 3, barkCol);
  const top = [0.33, 0.52, 0.17], bot = [0.055, 0.16, 0.075];
  const crown = [0.0, 4.65, -0.1];
  const lumps = [
    [0.05, 5.05, 0.0, 2.25, 1.40, 2.10, 11.0],
    [-2.05, 4.15, -0.35, 1.55, 1.10, 1.45, 12.0],
    [2.10, 4.25, 0.30, 1.60, 1.15, 1.50, 13.0],
    [0.55, 4.00, 1.70, 1.45, 1.05, 1.40, 14.0],
    [-0.55, 4.08, -1.78, 1.50, 1.05, 1.35, 15.0],
    [-1.15, 3.55, 0.85, 1.20, 0.90, 1.20, 16.0],
    [0.65, 5.90, 0.35, 1.30, 0.95, 1.25, 17.0],
  ];
  for (const L of lumps) clump(m, L[0], L[1], L[2], L[3], L[4], L[5], 5, 3, top, bot, L[6], 0.17, crown);
  return m.finish();
}

function makeRock() {
  const m = new MeshBuilder();
  blob(m, 0, 0.42, 0, 0.95, 0.74, 0.84, 7, 3, [0.62, 0.60, 0.56], [0.30, 0.29, 0.27], 5.0, 0.22);
  return m.finish();
}

// A clump of 6 narrow curved blades: root -> mid -> pointed tip, 3 triangles
// per blade (18 per tuft). Blades taper from the root and lean outward on a
// golden-angle spiral so the silhouette reads as a soft tuft rather than a
// spike. Colours run dark olive at the root to a sun-bleached tip; the shader
// uses height (vTip) for wind bend and backlit translucency.
function makeGrass() {
  const m = new MeshBuilder();
  const cRoot = [0.080, 0.150, 0.055];
  const cMid = [0.225, 0.390, 0.130];
  const cTip = [0.510, 0.670, 0.280];

  for (let k = 0; k < 6; k++) {
    const a = k * 2.39996 + 0.55 * Math.sin(k * 3.1 + 1.1);
    const dx = Math.cos(a), dz = Math.sin(a);
    const h1 = ((k * 37) % 11) / 11, h2 = ((k * 53) % 7) / 7, h3 = ((k * 29) % 13) / 13;
    const r0 = 0.02 + 0.15 * h1;           // root offset from the clump centre
    const h = 0.30 + 0.36 * h2;            // blade height (max 0.66 — see PROP_STYLE)
    const w0 = 0.028 + 0.020 * h3;         // half-width at the root
    const wm = w0 * 0.70;                  // half-width at mid height
    const lean = 0.10 + 0.30 * h2;         // outward reach of the tip
    const bendMid = 0.40 + 0.25 * h1;      // share of the lean reached by mid height
    const twist = (h3 - 0.5) * 1.1;        // angle the blade plane away from radial
    const ct = Math.cos(twist), st = Math.sin(twist);
    // side vector: perpendicular to the lean direction, rotated by twist
    const sx = -dz * ct - dx * st, sz = dx * ct - dz * st;
    const bx = dx * r0, bz = dz * r0;
    const mx = bx + dx * lean * bendMid, my = h * 0.58, mz = bz + dz * lean * bendMid;
    const tx = bx + dx * lean, tz = bz + dz * lean;
    // Soft normals tilted slightly outward give each blade its own response to
    // the sun while keeping the clump lit like the ground it grows from.
    const nl = Math.hypot(dx * 0.30, 1.0, dz * 0.30);
    const nx = (dx * 0.30) / nl, ny = 1.0 / nl, nz = (dz * 0.30) / nl;

    const bL = m.vert(bx - sx * w0, 0, bz - sz * w0, nx, ny, nz, cRoot[0], cRoot[1], cRoot[2]);
    const bR = m.vert(bx + sx * w0, 0, bz + sz * w0, nx, ny, nz, cRoot[0], cRoot[1], cRoot[2]);
    const mL = m.vert(mx - sx * wm, my, mz - sz * wm, nx, ny, nz, cMid[0], cMid[1], cMid[2]);
    const mR = m.vert(mx + sx * wm, my, mz + sz * wm, nx, ny, nz, cMid[0], cMid[1], cMid[2]);
    const tp = m.vert(tx, h, tz, nx, ny, nz, cTip[0], cTip[1], cTip[2]);
    m.tri(bL, bR, mR);
    m.tri(bL, mR, mL);
    m.tri(mL, mR, tp);
  }
  return m.finish();
}

function makeBeacon() {
  const m = new MeshBuilder();
  const stone = [0.56, 0.54, 0.50];
  // plinth
  lathe(m, 0, 0, [[0, 1.36, 0.70], [0.26, 1.30, 0.88], [0.42, 1.02, 1.0]], 8, stone[0], stone[1], stone[2]);
  disc(m, 0, 0.42, 0, 1.02, 8, stone[0], stone[1], stone[2], true);
  // pillar
  lathe(m, 0, 0, [[0.42, 0.50, 0.76], [2.3, 0.37, 0.90], [4.6, 0.27, 1.0]], 6, stone[0], stone[1], stone[2]);
  // cap
  lathe(m, 0, 0, [[4.6, 0.30, 0.92], [4.85, 0.44, 1.06]], 6, stone[0], stone[1], stone[2]);
  disc(m, 0, 4.85, 0, 0.44, 6, stone[0], stone[1], stone[2], true);
  // crystal (emissive; colour comes from the per-instance tint)
  const cy = 5.62, cr = 0.40, hh = 0.56;
  const top = m.vert(0, cy + hh, 0, 0, 1, 0, 1, 1, 1, 1);
  const bot = m.vert(0, cy - hh, 0, 0, -1, 0, 1, 1, 1, 1);
  const eq = [];
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * TAU;
    eq.push(m.vert(Math.cos(a) * cr, cy, Math.sin(a) * cr, Math.cos(a), 0, Math.sin(a), 1, 1, 1, 1));
  }
  for (let i = 0; i < 4; i++) {
    const a = eq[i], b = eq[(i + 1) % 4];
    m.tri(a, b, top);
    m.tri(b, a, bot);
  }
  return m.finish();
}

export function buildStaticMeshes() {
  return {
    pine: makePine(), fir: makeFir(), broadleaf: makeBroadleaf(), oak: makeOak(),
    rock: makeRock(), grass: makeGrass(), beacon: makeBeacon(),
  };
}

// ---------------------------------------------------------------- terrain ---

export function buildTerrain(cx, cz, lod) {
  const N = lod === 0 ? CFG.lod0Grid : CFG.lod1Grid;
  const step = CFG.chunkSize / (N - 1);
  const x0 = cx * CFG.chunkSize - HALF, z0 = cz * CFG.chunkSize - HALF;

  // (N+2)^2 height samples so normals at the chunk border match the neighbours.
  const E = N + 2, hs = new Float32Array(E * E);
  for (let j = 0; j < E; j++) {
    const z = z0 + (j - 1) * step;
    for (let i = 0; i < E; i++) hs[j * E + i] = heightAt(x0 + (i - 1) * step, z);
  }

  const SKIRT = 4 * N;
  const V = N * N + SKIRT;
  const verts = new Float32Array(V * 10);
  const heights = new Float32Array(N * N);
  const idx = [];
  const col = [0, 0, 0];
  let o = 0;

  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const h = hs[(j + 1) * E + (i + 1)];
      const hl = hs[(j + 1) * E + i], hr = hs[(j + 1) * E + i + 2];
      const hu = hs[j * E + (i + 1)], hd = hs[(j + 2) * E + (i + 1)];
      let nx = hl - hr, ny = 2 * step, nz = hu - hd;
      const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
      const wx = x0 + i * step, wz = z0 + j * step;
      colorAt(wx, wz, h, nx, ny, nz, col);
      const vi = j * N + i;
      heights[vi] = h;
      o = vi * 10;
      verts[o] = i * step; verts[o + 1] = h; verts[o + 2] = j * step;
      verts[o + 3] = nx; verts[o + 4] = ny; verts[o + 5] = nz;
      verts[o + 6] = col[0]; verts[o + 7] = col[1]; verts[o + 8] = col[2]; verts[o + 9] = 0;
    }
  }

  for (let j = 0; j < N - 1; j++) for (let i = 0; i < N - 1; i++) {
    const a = j * N + i, b = (j + 1) * N + i, c = j * N + i + 1, d = (j + 1) * N + i + 1;
    idx.push(a, b, c, c, b, d);
  }

  // Skirts: copy each border vertex straight down so LOD seams never show sky.
  const edge = (side, k) => {
    if (side === 0) return k;                         // z = 0
    if (side === 1) return (N - 1) * N + k;           // z = N-1
    if (side === 2) return k * N;                     // x = 0
    return k * N + (N - 1);                           // x = N-1
  };
  const DROP = 18;
  for (let side = 0; side < 4; side++) {
    for (let k = 0; k < N; k++) {
      const top = edge(side, k), dst = N * N + side * N + k, so = top * 10, d = dst * 10;
      verts[d] = verts[so]; verts[d + 1] = verts[so + 1] - DROP; verts[d + 2] = verts[so + 2];
      verts[d + 3] = verts[so + 3]; verts[d + 4] = verts[so + 4]; verts[d + 5] = verts[so + 5];
      verts[d + 6] = verts[so + 6] * 0.55; verts[d + 7] = verts[so + 7] * 0.55; verts[d + 8] = verts[so + 8] * 0.55; verts[d + 9] = 0;
    }
    for (let k = 0; k < N - 1; k++) {
      const a = edge(side, k), b = edge(side, k + 1);
      const a2 = N * N + side * N + k, b2 = a2 + 1;
      idx.push(a, a2, b, b, a2, b2);
    }
  }

  return { vertices: verts, indices: new Uint16Array(idx) };
}

// ----------------------------------------------------------------- scatter --

function nearBeacon(x, z, r) {
  const r2 = r * r;
  for (let i = 0; i < BEACONS.length; i++) {
    const dx = x - BEACONS[i].x, dz = z - BEACONS[i].z;
    if (dx * dx + dz * dz < r2) return true;
  }
  return false;
}

export function buildScatter(cx, cz, withGrass = true) {
  const x0 = cx * CFG.chunkSize - HALF, z0 = cz * CFG.chunkSize - HALF;
  const pines = new InstanceList(), firs = new InstanceList();
  const broadleaf = new InstanceList(), oaks = new InstanceList();
  const rocks = new InstanceList(), grass = new InstanceList();

  // ---- trees: 8x8 jittered candidates per chunk (8 m cells)
  const TC = 8, TSTEP = CFG.chunkSize / TC;
  for (let j = 0; j < TC; j++) for (let i = 0; i < TC; i++) {
    const kx = cx * 16 + i, kz = cz * 16 + j;
    const r1 = rand(kx, kz, 11), r2 = rand(kx, kz, 12), r3 = rand(kx, kz, 13);
    const r4 = rand(kx, kz, 14), r5 = rand(kx, kz, 15), r6 = rand(kx, kz, 16);
    const r7 = rand(kx, kz, 17);
    const x = x0 + (i + r1) * TSTEP, z = z0 + (j + r2) * TSTEP;
    const h = heightAt(x, z);
    if (h < 2.3 || h > 43) continue;
    if (x * x + z * z < 81) continue;                 // keep the spawn knoll open
    const f = forestAt(x, z);
    let density = 0.86 * smoothstep(-0.16, 0.30, f) + 0.014;
    if (r3 > density) continue;
    if (nearBeacon(x, z, 10)) continue;
    const n = normalAt(x, z, 1.3);
    if (1 - n[1] > 0.30) continue;
    const moist = moistureAt(x, z);
    const pineP = clamp(0.26 + (h - 12) * 0.024 + (0.5 - moist) * 0.6 + vnoise(x * 0.018, z * 0.018, SEED + 77) * 0.36, 0.06, 0.94);
    if (r4 < pineP) {
      // Firs take over from pines on higher, drier slopes; pines keep the rest.
      const firP = clamp(0.08 + (h - 17) * 0.035 + (0.45 - moist) * 0.55, 0.04, 0.72);
      if (r7 < firP) {
        firs.push(x, h - 0.14, z, 0.82 + r5 * 0.62, r6 * TAU, 1.02 + r5 * 0.34, 0.22, r1,
          0.80 + r2 * 0.22, 0.90 + r1 * 0.18, 0.90 + r3 * 0.20, 0);
      } else {
        pines.push(x, h - 0.14, z, 0.82 + r5 * 0.72, r6 * TAU, 0.92 + r5 * 0.24, 0.24, r1,
          0.82 + r1 * 0.24, 0.88 + r2 * 0.22, 0.82 + r3 * 0.22, 0);
      }
    } else {
      // Old wide oaks favour moist lowland; rounded broadleaf fills the rest.
      const oakP = clamp(0.30 + (16 - h) * 0.016 + (moist - 0.45) * 0.5, 0.08, 0.66);
      if (r7 < oakP) {
        oaks.push(x, h - 0.16, z, 0.86 + r5 * 0.58, r6 * TAU, 0.86 + r5 * 0.22, 0.22, r1,
          0.88 + r1 * 0.24, 0.88 + r2 * 0.18, 0.68 + r3 * 0.22, 0);
      } else {
        broadleaf.push(x, h - 0.14, z, 0.78 + r5 * 0.62, r6 * TAU, 0.90 + r5 * 0.28, 0.24, r1,
          0.86 + r1 * 0.26, 0.90 + r2 * 0.20, 0.70 + r3 * 0.26, 0);
      }
    }
  }

  // ---- rocks: 5x5 jittered candidates (12.8 m cells)
  const RC = 5, RSTEP = CFG.chunkSize / RC;
  for (let j = 0; j < RC; j++) for (let i = 0; i < RC; i++) {
    const kx = cx * 8 + i, kz = cz * 8 + j;
    const r1 = rand(kx, kz, 21), r2 = rand(kx, kz, 22), r3 = rand(kx, kz, 23);
    const r4 = rand(kx, kz, 24), r5 = rand(kx, kz, 25), r6 = rand(kx, kz, 26);
    const x = x0 + (i + r1) * RSTEP, z = z0 + (j + r2) * RSTEP;
    const h = heightAt(x, z);
    if (h < 0.7 || h > 46) continue;
    const n = normalAt(x, z, 1.6);
    const slope = 1 - n[1];
    const p = 0.07 + slope * 0.62 + (h > 32 ? 0.10 : 0);
    if (r3 > p) continue;
    if (nearBeacon(x, z, 6) || x * x + z * z < 36) continue;
    const scale = 0.45 + r4 * r4 * 1.7;
    const tint = 0.82 + r5 * 0.30;
    rocks.push(x, h - 0.20 * scale, z, scale, r6 * TAU, 0.80 + r5 * 0.5, 0, r1,
      tint, tint * 0.98, tint * 0.94, 0);
  }

  // ---- grass tufts: 20x20 jittered candidates (3.2 m cells); near (LOD0) chunks only
  if (!withGrass) {
    return {
      pines: pines.finish(), firs: firs.finish(), broadleaf: broadleaf.finish(), oaks: oaks.finish(),
      rocks: rocks.finish(), grass: new Float32Array(0),
    };
  }
  const GC = 26, GSTEP = CFG.chunkSize / GC;
  for (let j = 0; j < GC; j++) for (let i = 0; i < GC; i++) {
    const kx = cx * 32 + i, kz = cz * 32 + j;
    const r1 = rand(kx, kz, 31), r2 = rand(kx, kz, 32), r3 = rand(kx, kz, 33);
    const r4 = rand(kx, kz, 34), r5 = rand(kx, kz, 35), r6 = rand(kx, kz, 36);
    const x = x0 + (i + r1) * GSTEP, z = z0 + (j + r2) * GSTEP;
    const h = heightAt(x, z);
    if (h < 1.1 || h > 41) continue;
    // cheap slope test from the height field
    const hx = heightAt(x + 1.2, z) - heightAt(x - 1.2, z), hz = heightAt(x, z + 1.2) - heightAt(x, z - 1.2);
    const slope = Math.hypot(hx, hz) / 2.4;
    if (slope > 0.52) continue;
    const f = forestAt(x, z);
    // Grass grows in drifts: low-frequency patches decide where the meadow is
    // lush and where it thins out into bare, drier ground.
    const drift = vnoise(x * 0.045 + 3.1, z * 0.045 - 7.4, SEED + 131);
    const lush = smoothstep(0.28, 0.72, drift);
    const keep = (f > 0.14 ? 0.38 : 1.0) * (0.55 + 0.65 * lush);
    if (r3 > keep) continue;
    if (nearBeacon(x, z, 4.5)) continue;
    const moist = clamp(moistureAt(x, z) * 0.9 + 0.45, 0, 1);
    const dry = (1 - lush) * 0.55;         // sunny clearings turn golden
    const br = 0.84 + r5 * 0.30;
    grass.push(x, h, z, 0.78 + r4 * 0.62, r6 * TAU, 0.85 + r5 * 0.45, 0.72 + r5 * 0.55, r1,
      (lerp(1.00, 0.76, moist) + dry * 0.22) * br,
      (lerp(0.92, 1.00, moist) - dry * 0.04) * br,
      (lerp(0.62, 0.68, moist) - dry * 0.26) * br, 0);
  }

  return {
    pines: pines.finish(), firs: firs.finish(), broadleaf: broadleaf.finish(), oaks: oaks.finish(),
    rocks: rocks.finish(), grass: grass.finish(),
  };
}

// One call per worker job: bakes terrain for the requested LOD + the scatter lists.
export function buildChunk(cx, cz, lod) {
  return { terrain: buildTerrain(cx, cz, lod), scatter: buildScatter(cx, cz, lod === 0) };
}
