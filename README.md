# Ringlet — a tiny offline procedural open world

A small, dependency-free WebGL2 demo inspired by the streaming architecture of
project Auranthe, scaled down so it runs comfortably on a CPU-only laptop.

Everything you see is generated from a single seed at load time and while you
walk: terrain, colours, trees, rocks, grass, water, sky, clouds and the seven
lantern-stones. **No textures, no models, no fonts, no network requests.**
Close the network after the page loads and it keeps working.

## Play it

**Online (GitHub Pages):** <https://beatsaway.github.io/ringlet/>

Or run it locally. Double-click **`start.bat`** (Windows) or run:

```
cd ringlet
node serve.mjs            # http://localhost:8080/
```

`node serve.mjs 8081` picks another port. Open the printed URL in any
WebGL2-capable browser (Chrome, Edge, Firefox, Safari 15+).

> A local server is required because Ringlet uses ES modules and module Web
> Workers; opening `index.html` directly as `file://` is blocked by browsers.
> There is nothing to install: Node.js is the only requirement.

## Controls

| Input | Action |
| --- | --- |
| **Click** the canvas | Capture the mouse (first click on *Enter the island*) |
| **W A S D** | Walk / swim / fly |
| **Mouse** | Look around |
| **Shift** | Sprint |
| **Space** | Jump (or rise while flying) |
| **F** | Toggle fly mode |
| **C** / **Ctrl** | Descend while flying |
| **M** | Show / hide the map |
| **H** | Show / hide the stats HUD |
| **Esc** | Pause and release the mouse |

Find the **seven lantern-stones** (amber → teal on the map when lit). The
compass line under the map always points to the nearest unlit one.

## How it works

| Technique | Where |
| --- | --- |
| Deterministic value-noise world from one seed | `src/world.js` |
| Streamed 24 × 24 chunks (64 m each), LOD rings | `src/main.js`, `src/geometry.js` |
| Chunk baking in a small module Web Worker pool | `src/chunkWorker.js` |
| Skirted chunk meshes so LOD seams never show sky | `src/geometry.js` |
| Instanced trees / rocks / grass / beacons (one draw per kind) | `src/renderer.js` |
| Grass clumps: 6 curved blades, drift patches, travelling gust wind, backlit tips | `src/geometry.js`, `src/renderer.js` |
| Four procedural tree species (pine, fir, broadleaf, oak): bent lofted trunks with root flare, ragged drooping conifer whorls, sun-shaded leaf clumps; altitude/moisture choose the species | `src/geometry.js` |
| Foliage shading: crown-blended normals, baked sun/underside colour, wrap diffuse, dappled canopy, backlit translucency, leaf-scale wind shiver (baked foliage mask in `aGlow`) | `src/renderer.js` |
| Frustum culling of chunks and every instance | `src/math.js`, `src/main.js` |
| Distance fog + low-poly far trees (LOD1 scatter) | `src/renderer.js`, `src/config.js` |
| Procedural water, sky gradient and clouds in shaders | `src/renderer.js` |
| Dynamic resolution (0.5×–1.0×) driven by frame time | `src/main.js` |
| No external assets of any kind | everything |

### Files

```
ringlet/
  index.html          page shell + overlay / HUD markup
  start.bat           double-click launcher (starts server, opens browser)
  serve.mjs           tiny static file server (zero dependencies)
  package.json        "type": "module" only
  src/
    config.js         shared tuning constants (seed, radii, palette…)
    world.js          height / colour / moisture functions, lantern placement
    geometry.js       terrain grids, static tree/rock/beacon/grass meshes, scatter
    chunkWorker.js    worker entry: bake one chunk and transfer buffers back
    math.js           mat4 helpers + frustum extraction
    renderer.js       WebGL2 programs, static meshes, instancing, draw pass
    main.js           streaming manager, player controller, HUD, minimap, loop
    style.css         UI styling
```

### Tuning

Open `src/config.js` to change the seed, island size, streaming radius, fog
or movement speeds. `src/world.js` holds the terrain recipe (noise octaves,
mountain ridges, snow line) and the lantern names.
