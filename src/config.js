// Ringlet — shared tuning values.
export const CFG = {
  seed: 20261229,

  // World is a square grid of chunks, centred on (0, 0).
  worldChunks: 24,        // 24 x 24 chunks...
  chunkSize: 64,          // ...of 64 m  => 1536 m x 1536 m island
  waterY: 0,

  // Streaming radii measured in chunks, from the player to the chunk centre.
  nearRadius: 2.25,       // LOD0 (detailed terrain, real trees, grass)
  farRadius: 8.1,         // beyond this chunks are unloaded

  lod0Grid: 33,           // 2 m vertex spacing
  lod1Grid: 17,           // 4 m vertex spacing

  fogStart: 210,
  fogEnd: 560,
  viewFar: 1800,

  eyeHeight: 1.72,
  walkSpeed: 9.5,
  sprintSpeed: 19,
  flySpeed: 26,
  flySprint: 70,
  gravity: 24,
  jumpSpeed: 8.6,

  sunDir: [-0.46, 0.62, -0.36],

  // Palette (all in 0..1, display-referred)
  zenithColor: [0.20, 0.45, 0.79],
  horizonColor: [0.84, 0.90, 0.93],
  groundHaze: [0.72, 0.78, 0.80],
  fogColor: [0.80, 0.87, 0.91],
  sunColor: [1.0, 0.93, 0.78],
  skyAmbient: [0.46, 0.55, 0.66],
  groundAmbient: [0.21, 0.20, 0.17],
  waterDeep: [0.035, 0.20, 0.27],
  waterShallow: [0.11, 0.38, 0.40],
};

export const HALF = (CFG.worldChunks * CFG.chunkSize) / 2;
