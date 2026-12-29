// Ringlet — deterministic world definition.
// Shared by the main thread (player height, beacons) and the chunk workers
// (terrain meshes, tree/rock/grass placement). No assets, no textures:
// the entire island is a pure function of a seed + coordinates.

import { CFG, HALF } from './config.js';

export { HALF };
export const WATER_Y = CFG.waterY;

const SEED = CFG.seed | 0;

// ---------------------------------------------------------------- noise ----

function hash2(ix, iz, seed) {
  let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263) ^ Math.imul(seed | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export function vnoise(x, z, seed) {
  const ix = Math.floor(x), iz = Math.floor(z);
  const fx = x - ix, fz = z - iz;
  const u = fx * fx * (3 - 2 * fx);
  const v = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seed);
  const b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed);
  const d = hash2(ix + 1, iz + 1, seed);
  return (a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v) * 2 - 1;
}

function fbm(x, z, oct, seed) {
  let amp = 0.5, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < oct; i++) {
    sum += vnoise(x * freq, z * freq, seed + i * 1013) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / norm;
}

export function smoothstep(a, b, x) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
export function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
export function lerp(a, b, t) { return a + (b - a) * t; }

// -------------------------------------------------------------- terrain ----

// Height in metres. Water is at y = 0.
export function heightAt(x, z) {
  const S = SEED;
  // gentle domain warp so coastlines and ridges don't look grid-aligned
  const wx = x + 30 * vnoise(x * 0.0038 + 11.3, z * 0.0038 - 4.2, S + 1);
  const wz = z + 30 * vnoise(x * 0.0038 - 7.9, z * 0.0038 + 19.1, S + 2);

  const cont = fbm(wx * 0.00145 + 3.7, wz * 0.00145 - 8.1, 4, S + 10);
  let h = 14 + cont * 35;

  // mountains grow out of the highlands: a broad ridged range plus sharper
  // secondary crags where the range is already high
  const land = smoothstep(-0.10, 0.34, cont);
  const ridgeRaw = 1 - Math.abs(fbm(wx * 0.0030 - 2.2, wz * 0.0030 + 6.4, 3, S + 20));
  const broad = Math.pow(Math.max(0, ridgeRaw), 2.2);
  h += broad * 34 * land;
  const cragRaw = 1 - Math.abs(fbm(wx * 0.0074 + 8.3, wz * 0.0074 - 3.1, 2, S + 25));
  h += Math.pow(Math.max(0, cragRaw), 2.4) * 14 * land * (0.30 + 0.70 * broad);

  // small rolling detail
  h += fbm(wx * 0.009 + 9.1, wz * 0.009 + 1.7, 3, S + 30) * 3.4;

  // spawn knoll
  const r0 = (x * x + z * z) / (2 * 95 * 95);
  h += 15 * Math.exp(-r0);

  // lake basin south-east of spawn
  const lx = x - 255, lz = z + 165;
  h -= 38 * Math.exp(-(lx * lx + lz * lz) / (2 * 86 * 86));

  // fall away into the sea at the rim of the map -> island
  const r = Math.sqrt(x * x + z * z) / HALF;
  const edge = smoothstep(0.70, 0.97, r);
  h = h * (1 - edge) - 17 * edge;

  return h;
}

// Normal from central differences; returns [nx, ny, nz] (unit length).
export function normalAt(x, z, e = 1.4) {
  const hl = heightAt(x - e, z), hr = heightAt(x + e, z);
  const hu = heightAt(x, z - e), hd = heightAt(x, z + e);
  let nx = hl - hr, ny = 2 * e, nz = hu - hd;
  const l = Math.hypot(nx, ny, nz) || 1;
  return [nx / l, ny / l, nz / l];
}

export function moistureAt(x, z) {
  return clamp(fbm(x * 0.0050 + 40.7, z * 0.0050 - 13.3, 3, SEED + 40) * 0.9 + 0.5, 0, 1);
}
export function forestAt(x, z) {
  return fbm(x * 0.0062 - 22.4, z * 0.0062 + 7.8, 3, SEED + 50);
}

// Vertex colour for terrain at (x, z) with height h and normal n.
export function colorAt(x, z, h, nx, ny, nz, out) {
  const slope = 1 - ny;
  const moist = moistureAt(x, z);
  const forest = forestAt(x, z);
  const fine = vnoise(x * 0.13, z * 0.13, SEED + 60) * 0.5 + 0.5;
  const big = vnoise(x * 0.021, z * 0.021, SEED + 61) * 0.5 + 0.5;

  // grass: dry olive -> lush green, darker under the forest
  const gm = clamp(moist * 0.8 + big * 0.25 + 0.05, 0, 1);
  let r = lerp(0.46, 0.19, gm);
  let g = lerp(0.46, 0.40, gm);
  let b = lerp(0.22, 0.16, gm);
  const shade = (0.86 + fine * 0.24) * (1 - clamp(forest, 0, 1) * 0.17);
  r *= shade; g *= shade; b *= shade;

  // exposed rock on steep faces and high ground
  const rockMix = clamp(smoothstep(0.27, 0.50, slope) + smoothstep(40, 51, h) * 0.9, 0, 1);
  if (rockMix > 0) {
    const rr = lerp(0.40, 0.60, fine) * (0.9 + 0.1 * big);
    const rg = lerp(0.39, 0.57, fine) * (0.9 + 0.1 * big);
    const rb = lerp(0.37, 0.52, fine) * (0.9 + 0.1 * big);
    r = lerp(r, rr, rockMix); g = lerp(g, rg, rockMix); b = lerp(b, rb, rockMix);
  }

  // high snow caps
  const snow = smoothstep(50, 58, h) * smoothstep(0.62, 0.30, slope);
  if (snow > 0) {
    r = lerp(r, 0.88, snow); g = lerp(g, 0.90, snow); b = lerp(b, 0.93, snow);
  }

  // sand / beach around the waterline
  const beach = 1 - smoothstep(1.2, 3.2, h);
  if (beach > 0) {
    const wet = 1 - smoothstep(0.0, 1.2, h);
    const sr = lerp(0.82, 0.60, wet);
    const sg = lerp(0.76, 0.56, wet);
    const sb = lerp(0.57, 0.44, wet);
    r = lerp(r, sr, beach); g = lerp(g, sg, beach); b = lerp(b, sb, beach);
  }

  // sea bed
  if (h < -0.4) {
    const deep = smoothstep(-0.4, -9, h);
    r = lerp(r, 0.26, deep); g = lerp(g, 0.34, deep); b = lerp(b, 0.33, deep);
  }

  out[0] = clamp(r, 0, 1);
  out[1] = clamp(g, 0, 1);
  out[2] = clamp(b, 0, 1);
  return out;
}

// ------------------------------------------------------------- beacons -----

const BEACON_NAMES = ['Emberlight', 'Northwatch', 'Stillwater', 'Highseat', 'Mossgate', 'Sunward', 'Old Pine'];

// Seven lantern-stones spread across the island. Found by probing along rays.
export function generateBeacons() {
  const out = [];
  for (let k = 0; k < 7; k++) {
    const ang = 0.62 + k * (Math.PI * 2 / 7);
    let placed = null;
    for (let attempt = 0; attempt < 60 && !placed; attempt++) {
      const rad = 165 + (k % 3) * 92 + attempt * 13;
      const x = Math.cos(ang) * rad, z = Math.sin(ang) * rad;
      if (Math.abs(x) > HALF - 85 || Math.abs(z) > HALF - 85) continue;
      const h = heightAt(x, z);
      if (h < 5.5 || h > 36) continue;
      const n = normalAt(x, z, 2.5);
      if (1 - n[1] > 0.26) continue;
      // keep away from the lake
      const dl = Math.hypot(x - 255, z + 165);
      if (dl < 130) continue;
      placed = { name: BEACON_NAMES[k], x, z, y: h };
    }
    if (!placed) {
      const x = Math.cos(ang) * 210, z = Math.sin(ang) * 210;
      placed = { name: BEACON_NAMES[k], x, z, y: Math.max(heightAt(x, z), 2) };
    }
    out.push(placed);
  }
  return out;
}
