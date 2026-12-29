// Ringlet — main thread: streaming, player, HUD, minimap.
//
// The loop is deliberately boring:
//   workers bake chunks -> main thread uploads small GL buffers -> every frame
//   frustum-culls chunks + instances, uploads compact instance batches, draws.
// No build step, no libraries, no network.

import { CFG, HALF } from './config.js';
import { heightAt, colorAt, generateBeacons, clamp, lerp } from './world.js';
import { createRenderer } from './renderer.js';
import { mat4Perspective, mat4LookAt, mat4Multiply, extractFrustum, sphereInFrustum } from './math.js';

const CHUNK = CFG.chunkSize;
const GRID = CFG.worldChunks;
const TAU = Math.PI * 2;
const FOV_Y = (68 * Math.PI) / 180;
const TAN_HALF = Math.tan(FOV_Y / 2);
const BOUND = HALF - 14;
const GRASS_DIST = 104;
const GRASS_DIST2 = GRASS_DIST * GRASS_DIST;
const LOOK_SENS = 0.0022;
const INSTANCE_TRIS = { pine: 80, fir: 72, broadleaf: 174, oak: 206, rock: 42, beacon: 90, grass: 18 };
const BEACON_COUNT = 7;

const $ = (id) => document.getElementById(id);
const canvas = $('view');
const overlay = $('overlay');
const enterBtn = $('enter');
const bar = $('bar');
const progressText = $('progress-text');
const errorEl = $('error');
const hud = $('hud');
const hint = $('hint');
const toastEl = $('toast');
const mapWrap = $('mapwrap');
const mapCanvas = $('map');
const mapCtx = mapCanvas.getContext('2d');
const crosshair = $('crosshair');

// ------------------------------------------------------------------- state ---

const state = {
  ready: false, started: false, playing: false, hadLock: false,
  time: 0, lastRefresh: -10, emaMs: 16.7, scaleTimer: 0,
  renderScale: 1, dprCap: Math.min(window.devicePixelRatio || 1, 1.25),
  viewW: 0, viewH: 0, aspect: 16 / 9, hintUntil: 0,
};

const keys = new Set();
const player = {
  x: 0, z: 0, feet: heightAt(0, 0), vx: 0, vy: 0, vz: 0,
  yaw: 0.95, pitch: -0.04, onGround: true, fly: false, swimming: false,
};
const loading = { ready: 0, wanted: 0 };
let renderer = null;

const beacons = generateBeacons();
let foundCount = 0;

// ------------------------------------------------------------------ workers --

let workerCount = 1;
const workers = [];
const idleWorkers = [];
let queue = [];
let jobSeq = 0;
const chunks = new Map(); // key -> { cx, cz, key, target, meshes:[lod0,lod1], scatter, scatterLod, busy:Map<lod,id> }

const keyOf = (cx, cz) => cx + ',' + cz;

function pendingCount() {
  let n = queue.length;
  for (const e of chunks.values()) n += e.busy.size;
  return n;
}

function refreshDesired() {
  const px = player.x, pz = player.z;
  const near2 = (CFG.nearRadius * CHUNK) ** 2;
  const far2 = (CFG.farRadius * CHUNK) ** 2;
  const pcx = Math.floor((px + HALF) / CHUNK), pcz = Math.floor((pz + HALF) / CHUNK);
  const span = Math.ceil(CFG.farRadius) + 1;
  const live = new Set();
  const jobs = [];

  for (let cz = Math.max(0, pcz - span); cz <= Math.min(GRID - 1, pcz + span); cz++) {
    for (let cx = Math.max(0, pcx - span); cx <= Math.min(GRID - 1, pcx + span); cx++) {
      const mx = (cx + 0.5) * CHUNK - HALF - px, mz = (cz + 0.5) * CHUNK - HALF - pz;
      const d2 = mx * mx + mz * mz;
      if (d2 > far2) continue;
      const key = keyOf(cx, cz);
      live.add(key);
      let e = chunks.get(key);
      if (!e) {
        e = { cx, cz, key, target: 1, meshes: [null, null], scatter: null, scatterLod: 9, busy: new Map() };
        chunks.set(key, e);
      }
      const target = d2 <= near2 ? 0 : 1;
      e.target = target;
      if (!e.meshes[target] && !e.busy.has(target)) {
        jobs.push({ key, cx, cz, lod: target, prio: Math.sqrt(d2) + (target === 0 ? -CHUNK * 0.3 : 0) });
      }
    }
  }

  // unload chunks that fell out of the streaming radius
  for (const [key, e] of chunks) {
    if (live.has(key)) continue;
    if (e.meshes[0]) renderer.deleteTerrain(e.meshes[0]);
    if (e.meshes[1]) renderer.deleteTerrain(e.meshes[1]);
    chunks.delete(key);
  }

  jobs.sort((a, b) => b.prio - a.prio); // nearest job ends up at the top of the stack
  queue = jobs;
  pump();
  updateLoadingState();
}

function pump() {
  while (idleWorkers.length && queue.length) {
    const job = queue.pop();
    const e = chunks.get(job.key);
    if (!e || e.target !== job.lod || e.meshes[job.lod] || e.busy.has(job.lod)) continue;
    job.id = ++jobSeq;
    e.busy.set(job.lod, job.id);
    const w = idleWorkers.pop();
    w.postMessage(job);
  }
}

function onWorkerMessage(w, msg) {
  idleWorkers.push(w);
  const e = chunks.get(msg.key);
  if (e && e.busy.get(msg.lod) === msg.id) {
    e.busy.delete(msg.lod);
    if (e.cx === msg.cx && e.cz === msg.cz) {
      if (!e.meshes[msg.lod]) e.meshes[msg.lod] = renderer.uploadTerrain(msg.terrain);
      // LOD0 scatter is the richer one (it includes grass); never let a slower
      // LOD1 result overwrite it.
      if (e.scatter === null || msg.lod <= e.scatterLod) {
        e.scatter = msg.scatter;
        e.scatterLod = msg.lod;
      }
    }
  }
  refreshDesired();
}

function updateLoadingState() {
  let wanted = 0, ready = 0;
  for (const e of chunks.values()) {
    wanted++;
    if (e.meshes[e.target]) ready++;
  }
  loading.wanted = wanted; loading.ready = ready;

  if (state.ready) return;
  const pct = wanted > 0 ? ready / wanted : 0;
  bar.style.width = (pct * 100).toFixed(1) + '%';
  progressText.textContent = `Shaping the island from maths… ${ready} / ${wanted} chunks`;
  if (wanted > 0 && ready === wanted) {
    state.ready = true;
    bar.style.width = '100%';
    progressText.textContent = `Ready · ${wanted} chunks baked from one seed on ${workerCount} worker${workerCount > 1 ? 's' : ''} · no assets loaded`;
    enterBtn.disabled = false;
    enterBtn.textContent = 'Enter the island';
  }
}

// -------------------------------------------------------------------- input --

function requestLock() {
  try {
    const p = canvas.requestPointerLock && canvas.requestPointerLock();
    if (p && p.catch) p.catch(() => {});
  } catch {}
}

function enterGame(lock = true) {
  if (!state.ready) return;
  state.started = true;
  state.playing = true;
  keys.clear();
  document.body.classList.add('playing');
  overlay.classList.add('hidden');
  state.hintUntil = state.time + 11;
  enterBtn.blur();
  canvas.focus({ preventScroll: true });
  if (lock) requestLock();
}

function pauseGame() {
  if (!state.playing) return;
  state.playing = false;
  keys.clear();
  state.hadLock = false;
  // Make sure the cursor comes back even if the lock was not released by the
  // browser itself (e.g. Escape handled by our key listener).
  if (document.pointerLockElement === canvas) {
    try { document.exitPointerLock(); } catch {}
  }
  document.body.classList.remove('playing');
  overlay.classList.remove('hidden');
  enterBtn.textContent = 'Resume exploring';
  progressText.textContent = 'Paused — the island is still here, offline.';
}

document.addEventListener('pointerlockchange', () => {
  const locked = document.pointerLockElement === canvas;
  if (locked) {
    state.hadLock = true;
    if (state.ready && !state.playing) enterGame(false);
  } else if (state.playing && state.hadLock) {
    pauseGame();
  }
});
document.addEventListener('pointerlockerror', () => {});

enterBtn.addEventListener('click', () => enterGame(true));

canvas.addEventListener('click', () => {
  if (state.playing && document.pointerLockElement !== canvas) requestLock();
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

window.addEventListener('mousemove', (e) => {
  if (!state.playing || document.pointerLockElement !== canvas) return;
  player.yaw += e.movementX * LOOK_SENS;
  player.pitch = clamp(player.pitch - e.movementY * LOOK_SENS, -1.45, 1.45);
});

window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' || e.code === 'Tab') e.preventDefault();
  if (e.repeat) return;
  if (e.code === 'KeyM') { mapWrap.classList.toggle('hidden'); return; }
  if (e.code === 'KeyH') { hud.classList.toggle('hidden'); return; }
  if (e.code === 'Escape') { if (state.playing) pauseGame(); return; }
  if (!state.playing) return;
  keys.add(e.code);
  if (e.code === 'KeyF') {
    player.fly = !player.fly;
    if (player.fly) {
      player.onGround = false;
      player.vy = Math.max(player.vy, 4);
      showToast('Fly mode — Space rises · C descends · Shift boosts', 2800);
    } else {
      player.vy = 0;
      showToast('Walking', 1400);
    }
  }
});
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => keys.clear());
canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  pauseGame();
  showToast('Graphics context was lost — reload the page to continue.', 6000);
});

// ------------------------------------------------------------------- toasts --

let toastTimer = 0;
function showToast(text, ms = 3200) {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
}

// ------------------------------------------------------------------ movement --

function updatePlayer(dt) {
  if (!state.playing) return;

  const fwdX = Math.sin(player.yaw), fwdZ = -Math.cos(player.yaw);
  const rgtX = Math.cos(player.yaw), rgtZ = Math.sin(player.yaw);
  const fb = (keys.has('KeyW') ? 1 : 0) - (keys.has('KeyS') ? 1 : 0);
  const lr = (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0);
  const sprint = keys.has('ShiftLeft') || keys.has('ShiftRight');
  const jump = keys.has('Space');
  const sink = keys.has('KeyC') || keys.has('ControlLeft');

  if (player.fly) {
    const sp = Math.sin(player.pitch), cp = Math.cos(player.pitch);
    let tx = fwdX * cp * fb + rgtX * lr;
    let ty = sp * fb + (jump ? 1 : 0) - (sink ? 1 : 0);
    let tz = fwdZ * cp * fb + rgtZ * lr;
    const len = Math.hypot(tx, ty, tz);
    const speed = sprint ? CFG.flySprint : CFG.flySpeed;
    if (len > 0.001) { tx = (tx / len) * speed; ty = (ty / len) * speed; tz = (tz / len) * speed; }
    else { tx = ty = tz = 0; }
    const k = 1 - Math.exp(-dt * 7);
    player.vx += (tx - player.vx) * k;
    player.vy += (ty - player.vy) * k;
    player.vz += (tz - player.vz) * k;
    player.x = clamp(player.x + player.vx * dt, -BOUND, BOUND);
    player.z = clamp(player.z + player.vz * dt, -BOUND, BOUND);
    player.feet = clamp(player.feet + player.vy * dt, -22, 340);
    player.onGround = false;
    player.swimming = false;
    return;
  }

  const ground0 = heightAt(player.x, player.z);
  const swimming = ground0 < CFG.waterY - 0.95;
  player.swimming = swimming;

  const speed = (sprint ? CFG.sprintSpeed : CFG.walkSpeed) * (swimming ? 0.55 : 1);
  let mx = fwdX * fb + rgtX * lr, mz = fwdZ * fb + rgtZ * lr;
  const ml = Math.hypot(mx, mz);
  if (ml > 0.001) { mx = (mx / ml) * speed; mz = (mz / ml) * speed; } else { mx = 0; mz = 0; }
  const accel = player.onGround || swimming ? 11 : 3.2;
  const k = 1 - Math.exp(-dt * accel);
  player.vx += (mx - player.vx) * k;
  player.vz += (mz - player.vz) * k;

  const oldX = player.x, oldZ = player.z;
  player.x = clamp(player.x + player.vx * dt, -BOUND, BOUND);
  player.z = clamp(player.z + player.vz * dt, -BOUND, BOUND);
  const ground = heightAt(player.x, player.z);

  if (swimming) {
    // Float at the surface and paddle. (Weights are off, nobody is watching.)
    const target = CFG.waterY - 0.58;
    player.feet += (target - player.feet) * (1 - Math.exp(-dt * 6));
    player.vy = 0;
    player.onGround = false;
    return;
  }

  if (player.onGround) {
    if (jump) {
      player.vy = CFG.jumpSpeed;
      player.onGround = false;
      player.feet += player.vy * dt;
    } else if (ground > player.feet + 0.95) {
      // Too steep to walk up — stop at the foot of the slope.
      player.x = oldX; player.z = oldZ;
      player.vx *= 0.2; player.vz *= 0.2;
    } else if (ground >= player.feet - 0.75) {
      // Stick to the ground on gentle slopes.
      player.feet = ground; player.vy = 0;
    } else {
      // Walked off a ledge.
      player.onGround = false; player.vy = 0;
      player.vy -= CFG.gravity * dt;
      player.feet += player.vy * dt;
    }
  } else {
    player.vy = Math.max(player.vy - CFG.gravity * dt, -60);
    player.feet += player.vy * dt;
    if (player.feet <= ground) {
      player.feet = ground; player.vy = 0; player.onGround = true;
    }
  }

  // lantern discovery
  for (let i = 0; i < beacons.length; i++) {
    const b = beacons[i];
    if (b.found) continue;
    const dx = player.x - b.x, dz = player.z - b.z;
    if (dx * dx + dz * dz < 64 && Math.abs(player.feet - b.y) < 14) {
      b.found = true; foundCount++;
      showToast(`Lantern lit — ${b.name}  (${foundCount} / ${beacons.length})`, 3600);
      mapDirty = true;
      if (foundCount === beacons.length) {
        setTimeout(() => showToast('All seven lanterns lit — the island is yours to wander.', 5600), 3800);
      }
    }
  }
}

// ------------------------------------------------------------------ batching --

function makeBatch(cap) { return { data: new Float32Array(cap * 12), count: 0, cap }; }
const batches = {
  pine: makeBatch(4096), fir: makeBatch(2048), broadleaf: makeBatch(4096), oak: makeBatch(2048),
  rock: makeBatch(2048), beacon: makeBatch(16), grass: makeBatch(8192),
};

function batchPush(b, arr, o) {
  if (b.count >= b.cap) {
    const nd = new Float32Array(b.cap * 2 * 12);
    nd.set(b.data); b.data = nd; b.cap *= 2;
  }
  const d = b.data, k = b.count * 12;
  for (let i = 0; i < 12; i++) d[k + i] = arr[o + i];
  b.count++;
}

function batchPushRaw(b, x, y, z, s, yaw, stretch, sway, seed, tr, tg, tb, em) {
  if (b.count >= b.cap) {
    const nd = new Float32Array(b.cap * 2 * 12);
    nd.set(b.data); b.data = nd; b.cap *= 2;
  }
  const d = b.data, k = b.count * 12;
  d[k] = x; d[k + 1] = y; d[k + 2] = z; d[k + 3] = s;
  d[k + 4] = yaw; d[k + 5] = stretch; d[k + 6] = sway; d[k + 7] = seed;
  d[k + 8] = tr; d[k + 9] = tg; d[k + 10] = tb; d[k + 11] = em;
  b.count++;
}

function gather(batch, arr, planes, cyFactor, rFactor, maxDist2, px, pz) {
  const n = arr.length;
  for (let o = 0; o < n; o += 12) {
    const x = arr[o], z = arr[o + 2], s = arr[o + 3];
    if (maxDist2 < 1e30) {
      const dx = x - px, dz = z - pz;
      if (dx * dx + dz * dz > maxDist2) continue;
    }
    if (!sphereInFrustum(planes, x, arr[o + 1] + cyFactor * s, z, rFactor * s)) continue;
    batchPush(batch, arr, o);
  }
}

// ------------------------------------------------------------------ drawing --

const terrainDraws = [];
let lastStats = { draws: 0, tris: 0, terrain: 0, pine: 0, fir: 0, broadleaf: 0, oak: 0, rock: 0, grass: 0 };
let timeSec = 0;

function drawScene() {
  const W = state.viewW, H = state.viewH;
  if (!W || !H) return;

  const cp = Math.cos(player.pitch), sp = Math.sin(player.pitch);
  const sy = Math.sin(player.yaw), cy = Math.cos(player.yaw);
  const fwd = [sy * cp, sp, -cy * cp];
  const right = [cy, 0, sy];
  const up = [right[1] * fwd[2] - right[2] * fwd[1], right[2] * fwd[0] - right[0] * fwd[2], right[0] * fwd[1] - right[1] * fwd[0]];
  const eyeY = player.feet + CFG.eyeHeight;
  const eye = [player.x, eyeY, player.z];
  const view = mat4LookAt(eye, [eye[0] + fwd[0], eye[1] + fwd[1], eye[2] + fwd[2]], up);
  const proj = mat4Perspective(FOV_Y, W / H, 0.25, CFG.viewFar);
  const viewProj = mat4Multiply(proj, view);
  const planes = extractFrustum(viewProj);

  for (const k in batches) batches[k].count = 0;
  terrainDraws.length = 0;
  let tris = 0, terrainTris = 0;

  for (const e of chunks.values()) {
    const mesh = e.meshes[e.target] || e.meshes[1 - e.target];
    if (!mesh) continue;
    const ox = e.cx * CHUNK - HALF, oz = e.cz * CHUNK - HALF;
    if (!sphereInFrustum(planes, ox + CHUNK * 0.5, 12, oz + CHUNK * 0.5, 64)) continue;

    terrainDraws.push({ mesh, ox, oz });
    terrainTris += mesh.indexCount / 3;

    const sc = e.scatter;
    if (!sc) continue;
    const small = e.target === 0 && e.meshes[0] !== null;
    gather(batches.pine, sc.pines, planes, 3.5, 8.4, 1e30, 0, 0);
    gather(batches.fir, sc.firs, planes, 3.9, 8.8, 1e30, 0, 0);
    gather(batches.broadleaf, sc.broadleaf, planes, 3.1, 7.6, 1e30, 0, 0);
    gather(batches.oak, sc.oaks, planes, 2.7, 8.4, 1e30, 0, 0);
    if (small) {
      gather(batches.rock, sc.rocks, planes, 0.5, 2.0, 1e30, 0, 0);
      gather(batches.grass, sc.grass, planes, 0.35, 0.9, GRASS_DIST2, player.x, player.z);
    }
  }

  // Lantern-stones are always visible, independent of chunk streaming.
  for (let i = 0; i < beacons.length; i++) {
    const b = beacons[i];
    if (!sphereInFrustum(planes, b.x, b.y + 3, b.z, 5)) continue;
    const found = !!b.found;
    batchPushRaw(
      batches.beacon, b.x, b.y - 0.12, b.z, 1.08, i * 1.3, 1, 0, i,
      found ? 0.42 : 1.0, found ? 0.90 : 0.72, found ? 0.95 : 0.36, found ? 0.40 : 0.95
    );
  }

  let draws = terrainDraws.length;
  tris += terrainTris;
  for (const k in batches) {
    const b = batches[k];
    if (b.count > 0) { draws++; tris += b.count * INSTANCE_TRIS[k]; }
  }
  lastStats = {
    draws, tris, terrain: terrainDraws.length,
    pine: batches.pine.count, fir: batches.fir.count,
    broadleaf: batches.broadleaf.count, oak: batches.oak.count,
    rock: batches.rock.count, grass: batches.grass.count,
  };

  renderer.draw({
    time: state.time,
    viewProj,
    cam: { x: eye[0], y: eye[1], z: eye[2], forward: fwd, right, up, tanHalf: TAN_HALF, aspect: W / H },
    terrain: terrainDraws,
    batches,
  });
}

// ------------------------------------------------------------------ minimap --

let mapBase = null;
let mapDirty = true;
let mapTimer = 0;

function buildMapBase() {
  const N = 128;
  const hs = new Float32Array(N * N);
  const cell = (2 * HALF) / N;
  for (let j = 0; j < N; j++) {
    const z = ((j + 0.5) / N * 2 - 1) * HALF;
    for (let i = 0; i < N; i++) hs[j * N + i] = heightAt(((i + 0.5) / N * 2 - 1) * HALF, z);
  }
  const c = document.createElement('canvas');
  c.width = N; c.height = N;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(N, N);
  const col = [0, 0, 0];
  const sun = CFG.sunDir;
  const sl = Math.hypot(sun[0], sun[1], sun[2]);
  const sx = sun[0] / sl, syy = sun[1] / sl, sz = sun[2] / sl;
  const shallow = [0.20, 0.50, 0.60], deep = [0.045, 0.15, 0.25];

  for (let j = 0; j < N; j++) {
    const z = ((j + 0.5) / N * 2 - 1) * HALF;
    for (let i = 0; i < N; i++) {
      const x = ((i + 0.5) / N * 2 - 1) * HALF;
      const h = hs[j * N + i];
      let r, g, b;
      if (h <= CFG.waterY) {
        const d = clamp(-h / 16, 0, 1);
        const foam = 1 - clamp(-h / 0.7, 0, 1);
        r = lerp(shallow[0], deep[0], d) + foam * 0.16;
        g = lerp(shallow[1], deep[1], d) + foam * 0.16;
        b = lerp(shallow[2], deep[2], d) + foam * 0.16;
      } else {
        const hl = hs[j * N + Math.max(0, i - 1)], hr = hs[j * N + Math.min(N - 1, i + 1)];
        const hu = hs[Math.max(0, j - 1) * N + i], hd = hs[Math.min(N - 1, j + 1) * N + i];
        let nx = (hl - hr) / (2 * cell), ny = 1, nz = (hu - hd) / (2 * cell);
        const nl = Math.hypot(nx, ny, nz); nx /= nl; ny /= nl; nz /= nl;
        colorAt(x, z, h, nx, ny, nz, col);
        const ndl = Math.max(0, nx * sx + ny * syy + nz * sz);
        const light = 0.72 + 0.55 * ndl;
        r = col[0] * light; g = col[1] * light; b = col[2] * light;
      }
      const o = (j * N + i) * 4;
      img.data[o] = Math.round(clamp(r, 0, 1) * 255);
      img.data[o + 1] = Math.round(clamp(g, 0, 1) * 255);
      img.data[o + 2] = Math.round(clamp(b, 0, 1) * 255);
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  mapBase = c;
}

function drawMinimap() {
  if (!mapBase) return;
  const S = mapCanvas.width;
  mapCtx.clearRect(0, 0, S, S);
  mapCtx.imageSmoothingEnabled = true;
  mapCtx.drawImage(mapBase, 0, 0, S, S);
  const toMap = (v) => ((v + HALF) / (2 * HALF)) * S;

  for (const b of beacons) {
    const x = toMap(b.x), y = toMap(b.z);
    mapCtx.beginPath();
    mapCtx.arc(x, y, 5, 0, TAU);
    mapCtx.fillStyle = b.found ? '#6fe3e8' : '#ffc46b';
    mapCtx.fill();
    mapCtx.lineWidth = 2;
    mapCtx.strokeStyle = 'rgba(8,14,18,0.85)';
    mapCtx.stroke();
  }

  // player arrow
  const px = toMap(player.x), py = toMap(player.z);
  const fx = Math.sin(player.yaw), fy = -Math.cos(player.yaw);
  const rx = -fy, ry = fx;
  mapCtx.beginPath();
  mapCtx.moveTo(px + fx * 11, py + fy * 11);
  mapCtx.lineTo(px - fx * 6 + rx * 6.5, py - fy * 6 + ry * 6.5);
  mapCtx.lineTo(px - fx * 2.5, py - fy * 2.5);
  mapCtx.lineTo(px - fx * 6 - rx * 6.5, py - fy * 6 - ry * 6.5);
  mapCtx.closePath();
  mapCtx.fillStyle = '#ffffff';
  mapCtx.fill();
  mapCtx.lineWidth = 2;
  mapCtx.strokeStyle = 'rgba(8,14,18,0.9)';
  mapCtx.stroke();
  mapDirty = false;
}

// ---------------------------------------------------------------------- HUD --

let hudTimer = 0;
let mapRedrawTimer = 0;
const ARROWS = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];

function updateHud(dt) {
  hint.classList.toggle('hidden', !state.playing || state.time > state.hintUntil);

  hudTimer -= dt;
  if (hudTimer <= 0) {
    hudTimer = 0.2;
    const fps = 1000 / Math.max(state.emaMs, 0.1);
    $('s-fps').textContent = fps.toFixed(0);
    $('s-ms').textContent = state.emaMs.toFixed(1);
    $('s-draws').textContent = String(lastStats.draws);
    $('s-tris').textContent = (lastStats.tris / 1000).toFixed(0) + 'k';
    $('s-chunks').textContent = loading.ready + '/' + loading.wanted;
    $('s-queue').textContent = String(pendingCount());
    $('s-scale').textContent = Math.round(state.renderScale * 100) + '%';
    $('s-pos').textContent = `${player.x.toFixed(0)}, ${player.z.toFixed(0)}`;
    $('s-mode').textContent = player.fly ? 'fly' : player.swimming ? 'swim' : 'walk';

    $('l-count').textContent = `${foundCount} / ${beacons.length}`;
    let nearest = null, best = Infinity;
    for (const b of beacons) {
      if (b.found) continue;
      const d = Math.hypot(b.x - player.x, b.z - player.z);
      if (d < best) { best = d; nearest = b; }
    }
    if (nearest) {
      const dx = nearest.x - player.x, dz = nearest.z - player.z;
      let rel = Math.atan2(dx, -dz) - player.yaw;
      rel = Math.atan2(Math.sin(rel), Math.cos(rel));
      const arrow = ARROWS[((Math.round(rel / (Math.PI / 4)) % 8) + 8) % 8];
      $('l-next').textContent = `${arrow} ${nearest.name} · ${Math.round(best)} m`;
    } else {
      $('l-next').textContent = 'All lanterns lit ✦';
    }
  }

  mapRedrawTimer -= dt;
  if (mapDirty || mapRedrawTimer <= 0) {
    mapRedrawTimer = 0.1;
    if (!mapWrap.classList.contains('hidden')) drawMinimap();
  }
}

// --------------------------------------------------------------------- loop --

function applySize() {
  const cssW = Math.max(320, window.innerWidth), cssH = Math.max(240, window.innerHeight);
  const w = Math.max(320, Math.round(cssW * state.dprCap * state.renderScale));
  const h = Math.max(180, Math.round(cssH * state.dprCap * state.renderScale));
  if (w !== state.viewW || h !== state.viewH) {
    state.viewW = w; state.viewH = h; state.aspect = w / h;
    renderer.resize(w, h);
  }
}

function updateAdaptive(rawMs) {
  if (rawMs >= 250) return; // tab was hidden; don't punish the resolution
  state.emaMs = state.emaMs * 0.92 + rawMs * 0.08;
  state.scaleTimer += rawMs / 1000;
  if (state.scaleTimer < 1.0) return;
  state.scaleTimer = 0;
  if (!state.ready) return;
  let s = state.renderScale;
  if (state.emaMs > 21.5 && s > 0.5) s = Math.max(0.5, s - 0.12);
  else if (state.emaMs < 13.5 && s < 1) s = Math.min(1, s + 0.06);
  state.renderScale = s;
}

let lastNow = performance.now();
let frameCount = 0;

function frame(now) {
  requestAnimationFrame(frame);
  const rawMs = Math.max(0.1, now - lastNow);
  lastNow = now;
  const dt = Math.min(rawMs / 1000, 0.05);
  state.time += dt;
  timeSec = state.time;

  // attract mode before the first click: a slow sway around the spawn knoll
  if (!state.started) {
    player.yaw = 0.95 + Math.sin(state.time * 0.11) * 0.5;
    player.pitch = -0.035 + Math.sin(state.time * 0.07) * 0.03;
  }

  // reposition the streaming window only when the player actually moved
  if (state.time - state.lastRefresh > 0.35) {
    state.lastRefresh = state.time;
    refreshDesired();
  }

  updatePlayer(dt);
  applySize();
  drawScene();
  updateAdaptive(rawMs);
  updateHud(dt);
  frameCount++;
}

// --------------------------------------------------------------------- boot --

function fatal(message) {
  errorEl.textContent = message;
  errorEl.classList.remove('hidden');
  progressText.textContent = 'Could not start.';
  enterBtn.disabled = true;
  enterBtn.textContent = 'Unavailable';
}

function init() {
  try {
    renderer = createRenderer(canvas);
  } catch (err) {
    console.error(err);
    fatal('WebGL2 could not start in this browser. ' + (err && err.message ? err.message : ''));
    return;
  }

  workerCount = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
  try {
    for (let i = 0; i < workerCount; i++) {
      const w = new Worker(new URL('./chunkWorker.js', import.meta.url), { type: 'module' });
      w.onmessage = (e) => onWorkerMessage(w, e.data);
      w.onerror = (e) => console.error('chunk worker error:', e.message || e);
      workers.push(w); idleWorkers.push(w);
    }
  } catch (err) {
    console.error(err);
    fatal('Background workers could not start. Open this page through the local server (double-click start.bat or run "node serve.mjs"), not as a file:// URL.');
    return;
  }

  buildMapBase();
  applySize();
  window.addEventListener('resize', applySize);
  refreshDesired();
  requestAnimationFrame(frame);

  // Small inspection hook (handy for automated tests; harmless in normal use).
  window.__ringlet = {
    state, player, chunks, beacons, keys,
    enter() { enterGame(false); },
    pause() { pauseGame(); },
    setView(x, z, yaw = player.yaw, pitch = player.pitch) {
      player.x = x; player.z = z; player.feet = heightAt(x, z);
      player.vx = player.vy = player.vz = 0;
      player.yaw = yaw; player.pitch = pitch;
      player.onGround = true; player.fly = false;
      state.lastRefresh = -10;
    },
    setFly(on) { player.fly = !!on; player.onGround = false; if (!on) player.vy = 0; },
    refresh() { refreshDesired(); },
    get stats() {
      return {
        ready: state.ready, playing: state.playing, frame: frameCount, fps: 1000 / state.emaMs,
        scale: state.renderScale, loaded: loading.ready, wanted: loading.wanted, pending: pendingCount(),
        found: foundCount, ...lastStats,
      };
    },
  };
}

init();
