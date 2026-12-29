// Ringlet — chunk worker.
// Receives { key, cx, cz, lod } and posts back freshly baked geometry.
// All heavy procedural work (height sampling, colours, scatter placement)
// happens here, off the main thread.

import { buildChunk } from './geometry.js';

self.onmessage = (e) => {
  const { id, key, cx, cz, lod } = e.data;
  const t0 = performance.now();
  const { terrain, scatter } = buildChunk(cx, cz, lod);
  const s = scatter;
  const ms = performance.now() - t0;
  self.postMessage(
    { id, key, cx, cz, lod, ms, terrain, scatter },
    [
      terrain.vertices.buffer, terrain.indices.buffer,
      s.pines.buffer, s.firs.buffer, s.broadleaf.buffer, s.oaks.buffer,
      s.rocks.buffer, s.grass.buffer,
    ]
  );
};
