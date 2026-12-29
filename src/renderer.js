// Ringlet — WebGL2 renderer.
// No frameworks, no textures, no shadow maps: sky gradient + fog, vertex-coloured
// terrain, instanced low-poly props, and a procedural water shader.

import { CFG } from './config.js';
import { INSTANCE_FLOATS, buildStaticMeshes } from './geometry.js';

// ------------------------------------------------------------------ shaders --

const SKY_VS = `#version 300 es
precision highp float;
out vec2 vNdc;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  vNdc = p;
  gl_Position = vec4(p, 1.0, 1.0);
}`;

const SKY_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
out vec4 outColor;
uniform vec3 uForward, uRight, uUp, uCamPos, uSunDir;
uniform vec3 uZenith, uHorizon, uGroundHaze, uFogColor, uSunColor;
uniform float uTanHalf, uAspect, uTime;

float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i), b = hash21(i + vec2(1.0, 0.0)), c = hash21(i + vec2(0.0, 1.0)), d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + vec2(17.1, 9.2); a *= 0.5; }
  return s;
}

void main() {
  vec3 dir = normalize(uForward + uRight * (vNdc.x * uTanHalf * uAspect) + uUp * (vNdc.y * uTanHalf));
  float y = dir.y;
  vec3 col = mix(uHorizon, uZenith, pow(clamp(y, 0.0, 1.0), 0.55));
  col = mix(col, uGroundHaze, smoothstep(0.0, -0.14, y));

  float s = max(dot(dir, uSunDir), 0.0);
  col += uSunColor * (pow(s, 900.0) * 2.4 + pow(s, 48.0) * 0.24 + pow(s, 6.0) * 0.08);

  if (y > 0.015) {
    vec2 cp = uCamPos.xz * 0.00035 + dir.xz / (y + 0.08) * 0.55 + vec2(uTime * 0.0035, uTime * 0.0012);
    float c = fbm(cp * 1.6 + vec2(3.1, 7.7));
    c = smoothstep(0.50, 0.78, c) * smoothstep(0.015, 0.16, y);
    vec3 cloudCol = mix(vec3(0.96, 0.97, 0.98), uSunColor, 0.25 + 0.35 * pow(s, 3.0));
    col = mix(col, cloudCol, c * 0.72);
  }

  col = mix(uFogColor, col, smoothstep(-0.03, 0.10, y));
  outColor = vec4(col, 1.0);
}`;

const TERRAIN_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec3 aColor;
layout(location=3) in float aGlow;
uniform mat4 uViewProj;
uniform vec3 uOffset;
out vec3 vWorld; out vec3 vNormal; out vec3 vColor;
void main() {
  vec3 w = aPos + uOffset;
  vWorld = w; vNormal = aNormal; vColor = aColor;
  gl_Position = uViewProj * vec4(w, 1.0);
}`;

const TERRAIN_FS = `#version 300 es
precision highp float;
in vec3 vWorld; in vec3 vNormal; in vec3 vColor;
out vec4 outColor;
uniform vec3 uCamPos, uSunDir, uSunColor, uSkyAmbient, uGroundAmbient, uFogColor;
uniform float uFogStart, uFogEnd;

float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i), b = hash21(i + vec2(1.0, 0.0)), c = hash21(i + vec2(0.0, 1.0)), d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

void main() {
  vec3 n = normalize(vNormal);
  float ndl = max(dot(n, uSunDir), 0.0);
  vec3 hemi = mix(uGroundAmbient, uSkyAmbient, 0.5 + 0.5 * n.y);
  vec3 col = vColor * (hemi + uSunColor * ndl);
  col += vColor * vec3(0.05, 0.06, 0.05) * (1.0 - ndl);

  // Procedural ground variation: broad dry/lush patches plus fine grain near
  // the camera (faded out with distance so it never shimmers).
  float dist = distance(vWorld, uCamPos);
  float dryness = smoothstep(0.30, 0.72, vnoise(vWorld.xz * 0.055 + 11.7));
  col *= mix(vec3(1.0), vec3(1.09, 1.04, 0.87), dryness * 0.5);
  float fade = 1.0 - smoothstep(30.0, 130.0, dist);
  float grain = vnoise(vWorld.xz * 0.55) * 0.6 + vnoise(vWorld.xz * 1.9 + 7.3) * 0.4;
  col *= 1.0 + (grain - 0.5) * 0.24 * fade;

  float f = smoothstep(uFogStart, uFogEnd, dist);
  col = mix(col, uFogColor, f);
  outColor = vec4(col, 1.0);
}`;

const OBJECT_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec3 aColor;
layout(location=3) in float aGlow;
layout(location=4) in vec4 aPS;      // x, y, z, scale
layout(location=5) in vec4 aYaw;     // yaw, stretch, sway, seed
layout(location=6) in vec4 aTint;    // rgb tint, emissive amount
uniform mat4 uViewProj;
uniform float uTime, uWindScale, uMeshHeight;
out vec3 vWorld; out vec3 vNormal; out vec3 vColor; out vec3 vTint; out float vGlow; out float vEmissive; out float vTip; out float vFol;

const vec2 WIND = vec2(0.8, 0.6);   // unit wind direction (x, z)

vec3 rotY(vec3 p, float a) { float c = cos(a), s = sin(a); return vec3(c * p.x + s * p.z, p.y, -s * p.x + c * p.z); }

void main() {
  vec3 p = aPos;
  p.y *= aYaw.y;

  // aGlow doubles as a foliage mask on trees (aTint.a == 0 there); on lantern
  // crystals it stays an emissive glow (aTint.a > 0).
  float em = step(0.01, aTint.a);
  float fol = aGlow * (1.0 - em);

  // Wind: a travelling wave blows across the whole island, slower gust fronts
  // roll through it, and each instance adds a quick flutter. Displacement is
  // proportional to height above the base, so roots stay planted while tips
  // move most. Grass (uWindScale ~0.55) leans much further than trees (~0.15).
  float hgt = max(aPos.y, 0.0);
  float along = dot(aPS.xz, WIND);
  float wave = sin(along * 0.11 - uTime * 1.9 + aYaw.w * 6.2832);
  float gust = sin(along * 0.021 - uTime * 0.55 + sin(aPS.x * 0.013 + aPS.z * 0.017) * 1.6) * 0.5 + 0.5;
  gust = smoothstep(0.25, 0.85, gust);
  float flutter = sin(uTime * 5.3 + aYaw.w * 41.0 + aPos.x * 4.0 + aPos.z * 4.0);
  float k = aYaw.z * uWindScale * hgt;
  float bend = k * (0.20 + wave * 0.18 + gust * 0.55 + flutter * 0.06);
  p.x += bend * WIND.x - flutter * k * 0.07 * WIND.y;
  p.z += bend * WIND.y + flutter * k * 0.07 * WIND.x;

  // Foliage shivers in leaf-sized waves on top of the bough sway, and the
  // whole crown lifts a little as a gust arrives. Trunks never get this.
  float leafW = fol * aYaw.z;
  float sh1 = sin(uTime * 6.1 + aYaw.w * 57.0 + aPos.x * 3.7 + aPos.y * 5.3 + aPos.z * 4.1);
  float sh2 = cos(uTime * 4.7 + aYaw.w * 23.0 + aPos.x * 2.3 + aPos.y * 3.9 - aPos.z * 3.1);
  p.x += leafW * (0.050 * sh1 + 0.040 * gust - 0.020);
  p.z += leafW * (0.050 * sh2 + 0.030 * gust);
  p.y += leafW * (0.022 * sh1 + 0.035 * (gust - 0.5));

  p = rotY(p, aYaw.x) * aPS.w;
  vWorld = p + aPS.xyz;
  float sc = max(aPS.w, 0.001);
  vNormal = normalize(rotY(vec3(aNormal.x / sc, aNormal.y / (sc * max(aYaw.y, 0.001)), aNormal.z / sc), aYaw.x));
  vColor = aColor; vTint = aTint.rgb; vEmissive = aTint.a;
  vGlow = aGlow * em;
  vFol = fol;
  // 0 at the base, 1 at the mesh's nominal tip height (squared for a softer curve)
  float tip = clamp(aPos.y / max(uMeshHeight, 0.001), 0.0, 1.0);
  vTip = tip * tip;
  gl_Position = uViewProj * vec4(vWorld, 1.0);
}`;

const OBJECT_FS = `#version 300 es
precision highp float;
in vec3 vWorld; in vec3 vNormal; in vec3 vColor; in vec3 vTint; in float vGlow; in float vEmissive; in float vTip; in float vFol;
out vec4 outColor;
uniform vec3 uCamPos, uSunDir, uSunColor, uSkyAmbient, uGroundAmbient, uFogColor;
uniform float uFogStart, uFogEnd, uTime, uTranslucency, uFoliage;
void main() {
  float fol = clamp(vFol, 0.0, 1.0);
  vec3 n = normalize(vNormal);
  float ndl = max(dot(n, uSunDir), 0.0);
  // Leaves scatter light under the skin, so foliage gets a soft wrap term.
  float wrap = clamp((dot(n, uSunDir) + 0.30) / 1.30, 0.0, 1.0);
  ndl = mix(ndl, wrap, fol * 0.55);
  vec3 hemi = mix(uGroundAmbient, uSkyAmbient, 0.5 + 0.5 * n.y);
  vec3 albedo = vColor * mix(vTint, vec3(1.0), max(vGlow, step(0.01, vEmissive)));
  float pulse = 0.84 + 0.16 * sin(uTime * 2.6 + vWorld.x * 0.7 + vWorld.z * 0.3);
  vec3 glow = vColor * vTint * vEmissive * pulse * 1.6;
  vec3 col = albedo * (hemi + uSunColor * ndl) + glow;
  col += albedo * vec3(0.05, 0.06, 0.05) * (1.0 - ndl);

  // Dappled foliage: a little break-up so large crowns do not read as flat paint.
  float dap = 0.5 + 0.5 * sin(vWorld.x * 1.9 + vWorld.z * 2.7 + vWorld.y * 1.3 + vColor.g * 9.0);
  float dap2 = 0.5 + 0.5 * sin(vWorld.x * -3.1 + vWorld.y * 4.3 + vWorld.z * 1.7);
  col *= 1.0 + fol * (dap * 0.10 + dap2 * 0.07 - 0.085);

  // Translucent tips: when the sun sits behind a blade/leaf, light passes
  // through and the tip warms up. Only views looking toward the sun get it.
  // Grass masks by height (vTip); trees mask by baked foliage (vFol).
  vec3 viewRay = normalize(vWorld - uCamPos);
  float back = pow(clamp(dot(viewRay, uSunDir), 0.0, 1.0), 2.2);
  float mask = mix(vTip, fol, uFoliage);
  col += albedo * uSunColor * vec3(1.14, 1.06, 0.62) * (back * mask * uTranslucency);

  float f = smoothstep(uFogStart, uFogEnd, distance(vWorld, uCamPos));
  col = mix(col, uFogColor, f);
  outColor = vec4(col, 1.0);
}`;

const WATER_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
uniform mat4 uViewProj;
out vec3 vWorld;
void main() {
  vWorld = aPos;
  gl_Position = uViewProj * vec4(aPos, 1.0);
}`;

const WATER_FS = `#version 300 es
precision highp float;
in vec3 vWorld;
out vec4 outColor;
uniform vec3 uCamPos, uSunDir, uSunColor, uZenith, uHorizon, uFogColor, uWaterDeep, uWaterShallow;
uniform float uTime, uFogStart, uFogEnd;

float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i), b = hash21(i + vec2(1.0, 0.0)), c = hash21(i + vec2(0.0, 1.0)), d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float swell(vec2 p, float t) {
  return 0.55 * sin(p.x * 0.13 + t * 0.7) + 0.45 * sin(p.y * 0.17 - t * 0.85 + 1.7)
       + 0.40 * sin((p.x + p.y) * 0.09 + t * 0.5);
}
float ripple(vec2 p, float t) {
  return (vnoise(p * 0.55 + vec2(t * 0.25, -t * 0.18)) - 0.5) * 0.9
       + (vnoise(p * 1.70 + vec2(-t * 0.40, t * 0.30)) - 0.5) * 0.35;
}
float heightAt(vec2 p, float t, float near) {
  float h = swell(p, t) * 0.55;
  if (near > 0.01) h += ripple(p, t) * near * 0.30;
  return h;
}

void main() {
  vec2 p = vWorld.xz;
  float dist = distance(vWorld, uCamPos);
  float near = 1.0 - smoothstep(35.0, 260.0, dist);
  float e = 0.45;
  float c = heightAt(p, uTime, near);
  float dx = heightAt(p + vec2(e, 0.0), uTime, near) - heightAt(p - vec2(e, 0.0), uTime, near);
  float dz = heightAt(p + vec2(0.0, e), uTime, near) - heightAt(p - vec2(0.0, e), uTime, near);
  vec3 n = normalize(vec3(-dx / (2.0 * e), 1.0, -dz / (2.0 * e)));

  vec3 V = normalize(uCamPos - vWorld);
  float ndv = clamp(dot(n, V), 0.0, 1.0);
  float fres = 0.03 + 0.97 * pow(1.0 - ndv, 5.0);
  vec3 R = reflect(-V, n);
  R.y = abs(R.y);
  vec3 skyRefl = mix(uHorizon, uZenith, pow(clamp(R.y, 0.0, 1.0), 0.55));
  vec3 body = mix(uWaterDeep, uWaterShallow, smoothstep(0.25, 0.95, ndv));
  body += vec3(0.0, 0.03, 0.03) * (c + 0.8);
  vec3 col = mix(body, skyRefl, clamp(fres, 0.0, 0.9));
  float sd = max(dot(R, uSunDir), 0.0);
  float spec = pow(sd, 220.0) * 1.6 + pow(sd, 24.0) * 0.10;
  col += uSunColor * spec;

  float f = smoothstep(uFogStart, uFogEnd, dist);
  col = mix(col, uFogColor, f);
  float alpha = mix(0.56, 0.96, fres);
  alpha = mix(alpha, 1.0, f);
  outColor = vec4(col, alpha);
}`;

// --------------------------------------------------------------- GL helpers --

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error('Shader compile failed: ' + log);
  }
  return sh;
}

function makeProgram(gl, vsSrc, fsSrc) {
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs); gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs); gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error('Program link failed: ' + gl.getProgramInfoLog(prog));
  }
  const u = {};
  const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(prog, i);
    const name = info.name.replace(/\[0\]$/, '');
    u[name] = gl.getUniformLocation(prog, info.name);
  }
  return { prog, u };
}

function normalize3(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

const SUN = normalize3(CFG.sunDir);
const STATIC_ORDER = ['pine', 'fir', 'broadleaf', 'oak', 'rock', 'beacon', 'grass'];
const INSTANCE_CAP = { pine: 2048, fir: 2048, broadleaf: 2048, oak: 2048, rock: 1024, beacon: 16, grass: 8192 };
// Per-batch shading style: wind bend per metre of height, nominal mesh height,
// how strongly the sun backlights it, and whether its translucency mask comes
// from baked foliage (trees) instead of height (grass).
const PROP_STYLE = {
  pine:      { wind: 0.15, height: 7.3, trans: 0.08, foliage: 1 },
  fir:       { wind: 0.13, height: 8.2, trans: 0.08, foliage: 1 },
  broadleaf: { wind: 0.15, height: 7.3, trans: 0.42, foliage: 1 },
  oak:       { wind: 0.13, height: 7.0, trans: 0.38, foliage: 1 },
  rock:      { wind: 0.0,  height: 1.5, trans: 0.0,  foliage: 0 },
  beacon:    { wind: 0.0,  height: 6.4, trans: 0.0,  foliage: 0 },
  grass:     { wind: 0.55, height: 0.66, trans: 0.9, foliage: 0 },
};

// ------------------------------------------------------------------ renderer --

export function createRenderer(canvas) {
  const gl = canvas.getContext('webgl2', {
    antialias: true, alpha: false, depth: true, stencil: false,
    powerPreference: 'high-performance',
  });
  if (!gl) throw new Error('WebGL2 is not available in this browser.');

  const sky = makeProgram(gl, SKY_VS, SKY_FS);
  const terrain = makeProgram(gl, TERRAIN_VS, TERRAIN_FS);
  const object = makeProgram(gl, OBJECT_VS, OBJECT_FS);
  const water = makeProgram(gl, WATER_VS, WATER_FS);

  const emptyVao = gl.createVertexArray();

  // ---- static instanced meshes
  const defs = buildStaticMeshes();
  const meshes = {};
  for (const name of STATIC_ORDER) {
    const def = defs[name];
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, def.vertices, gl.STATIC_DRAW);
    for (let a = 0; a < 4; a++) {
      gl.enableVertexAttribArray(a);
      gl.vertexAttribPointer(a, a === 3 ? 1 : 3, gl.FLOAT, false, 40, a * 12);
    }

    const instCap = INSTANCE_CAP[name] || 1024;
    const instBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    gl.bufferData(gl.ARRAY_BUFFER, instCap * INSTANCE_FLOATS * 4, gl.DYNAMIC_DRAW);
    for (let a = 0; a < 3; a++) {
      gl.enableVertexAttribArray(4 + a);
      gl.vertexAttribPointer(4 + a, 4, gl.FLOAT, false, INSTANCE_FLOATS * 4, a * 16);
      gl.vertexAttribDivisor(4 + a, 1);
    }

    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, def.indices, gl.STATIC_DRAW);

    gl.bindVertexArray(null);
    meshes[name] = { vao, ibo, indexCount: def.indexCount, instBuf, instCap };
  }

  // ---- water plane (one big quad, animated entirely in the fragment shader)
  const R = 2800;
  const waterVao = gl.createVertexArray();
  gl.bindVertexArray(waterVao);
  const waterVbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, waterVbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
    -R, 0, -R, -R, 0, R, R, 0, -R,
    R, 0, -R, -R, 0, R, R, 0, R,
  ]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  gl.bindVertexArray(null);

  gl.disable(gl.CULL_FACE);
  let viewW = 0, viewH = 0;

  function resize(w, h) {
    if (w === viewW && h === viewH) return;
    viewW = w; viewH = h;
    canvas.width = w; canvas.height = h;
  }

  function uploadTerrain(t) {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, t.vertices, gl.STATIC_DRAW);
    for (let a = 0; a < 4; a++) {
      gl.enableVertexAttribArray(a);
      gl.vertexAttribPointer(a, a === 3 ? 1 : 3, gl.FLOAT, false, 40, a * 12);
    }
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, t.indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    return { vao, vbo, ibo, indexCount: t.indices.length };
  }

  function deleteTerrain(mesh) {
    if (!mesh) return;
    gl.deleteVertexArray(mesh.vao);
    gl.deleteBuffer(mesh.vbo);
    gl.deleteBuffer(mesh.ibo);
  }

  function setWorldUniforms(u, cam) {
    gl.uniform3f(u.uCamPos, cam.x, cam.y, cam.z);
    gl.uniform3fv(u.uSunDir, SUN);
    gl.uniform3fv(u.uSunColor, CFG.sunColor);
    gl.uniform3fv(u.uSkyAmbient, CFG.skyAmbient);
    gl.uniform3fv(u.uGroundAmbient, CFG.groundAmbient);
    gl.uniform3fv(u.uFogColor, CFG.fogColor);
    gl.uniform1f(u.uFogStart, CFG.fogStart);
    gl.uniform1f(u.uFogEnd, CFG.fogEnd);
  }

  function draw(f) {
    const cam = f.cam;
    gl.viewport(0, 0, viewW, viewH);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(true);
    gl.clearColor(CFG.fogColor[0], CFG.fogColor[1], CFG.fogColor[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // 1. Sky — fullscreen triangle, no depth.
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.useProgram(sky.prog);
    gl.uniform3fv(sky.u.uForward, cam.forward);
    gl.uniform3fv(sky.u.uRight, cam.right);
    gl.uniform3fv(sky.u.uUp, cam.up);
    gl.uniform3f(sky.u.uCamPos, cam.x, cam.y, cam.z);
    gl.uniform3fv(sky.u.uSunDir, SUN);
    gl.uniform3fv(sky.u.uZenith, CFG.zenithColor);
    gl.uniform3fv(sky.u.uHorizon, CFG.horizonColor);
    gl.uniform3fv(sky.u.uGroundHaze, CFG.groundHaze);
    gl.uniform3fv(sky.u.uFogColor, CFG.fogColor);
    gl.uniform3fv(sky.u.uSunColor, CFG.sunColor);
    gl.uniform1f(sky.u.uTanHalf, cam.tanHalf);
    gl.uniform1f(sky.u.uAspect, cam.aspect);
    gl.uniform1f(sky.u.uTime, f.time);
    gl.bindVertexArray(emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 2. Terrain.
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.useProgram(terrain.prog);
    gl.uniformMatrix4fv(terrain.u.uViewProj, false, f.viewProj);
    setWorldUniforms(terrain.u, cam);
    for (let i = 0; i < f.terrain.length; i++) {
      const t = f.terrain[i];
      gl.uniform3f(terrain.u.uOffset, t.ox, 0, t.oz);
      gl.bindVertexArray(t.mesh.vao);
      gl.drawElements(gl.TRIANGLES, t.mesh.indexCount, gl.UNSIGNED_SHORT, 0);
    }

    // 3. Instanced props (opaque).
    gl.useProgram(object.prog);
    gl.uniformMatrix4fv(object.u.uViewProj, false, f.viewProj);
    gl.uniform1f(object.u.uTime, f.time);
    setWorldUniforms(object.u, cam);
    for (let k = 0; k < STATIC_ORDER.length; k++) {
      const name = STATIC_ORDER[k];
      const b = f.batches[name];
      if (!b || b.count === 0) continue;
      const m = meshes[name];
      const style = PROP_STYLE[name] || { wind: 0.15, height: 7.0, trans: 0.0, foliage: 0 };
      gl.uniform1f(object.u.uWindScale, style.wind);
      gl.uniform1f(object.u.uMeshHeight, style.height);
      gl.uniform1f(object.u.uTranslucency, style.trans);
      gl.uniform1f(object.u.uFoliage, style.foliage);
      const floats = b.count * INSTANCE_FLOATS;
      gl.bindVertexArray(m.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, m.instBuf);
      if (floats > m.instCap) {
        m.instCap = Math.max(floats, m.instCap * 2);
        gl.bufferData(gl.ARRAY_BUFFER, m.instCap * INSTANCE_FLOATS * 4, gl.DYNAMIC_DRAW);
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, b.data, 0, floats);
      gl.drawElementsInstanced(gl.TRIANGLES, m.indexCount, gl.UNSIGNED_SHORT, 0, b.count);
    }

    // 4. Water — alpha blended, no depth writes.
    gl.useProgram(water.prog);
    gl.uniformMatrix4fv(water.u.uViewProj, false, f.viewProj);
    gl.uniform1f(water.u.uTime, f.time);
    gl.uniform3f(water.u.uCamPos, cam.x, cam.y, cam.z);
    gl.uniform3fv(water.u.uSunDir, SUN);
    gl.uniform3fv(water.u.uSunColor, CFG.sunColor);
    gl.uniform3fv(water.u.uZenith, CFG.zenithColor);
    gl.uniform3fv(water.u.uHorizon, CFG.horizonColor);
    gl.uniform3fv(water.u.uFogColor, CFG.fogColor);
    gl.uniform3fv(water.u.uWaterDeep, CFG.waterDeep);
    gl.uniform3fv(water.u.uWaterShallow, CFG.waterShallow);
    gl.uniform1f(water.u.uFogStart, CFG.fogStart);
    gl.uniform1f(water.u.uFogEnd, CFG.fogEnd);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.bindVertexArray(waterVao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
  }

  return { gl, resize, uploadTerrain, deleteTerrain, draw };
}
