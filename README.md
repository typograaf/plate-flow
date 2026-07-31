# Plate Flow

A dinner plate, repeated along a path in 3D, lit like a studio render. Drag a
plate and it pulls; its neighbours interpolate along with it.

    npm install
    npm run dev

## The interaction

- **Drag a plate** — it follows the cursor along its vertical axis, up or down,
  and springs back to rest on release. The plate tracks the closest approach
  between the cursor ray and that axis, so it stays under the grab point at any
  camera angle or zoom rather than drifting off with a scaled pixel delta.
- **Shift-scroll** — resizes the brush. The brush is measured along the
  sequence, not in space, so what moves with a dragged plate is its neighbours
  in index order and the crest follows the row.
- **Scroll** — zooms. Zoom is kept as a multiple of the framing distance, so
  changing the arrangement refits the camera without throwing away how far in
  you had come.
- **Drag the background** — orbits.

Displacement is a raised-cosine bell over the brush width, so the row moves as a
smooth wave rather than a block. Each plate runs its own spring — `bounce` sets
the damping ratio, from a dead-stop settle to a loose overshoot.

## Controls

| | |
|---|---|
| `plates` | how many plates in the sequence (8–96) |
| `spread` | spacing along the path, as a fraction of the plate diameter — below ~0.3 they fuse into a tube |
| `curve` | morphs the path: 0 is a straight row, 0.5 a half turn, 1 a closed ring |
| `rise` | vertical climb from the first plate to the last; with `curve` at 1 this makes a helix |
| `tilt` | plate lean about the path |
| `thickness` | scales the plate through its own axis |
| `brush` | how far the wave reaches either side of the dragged plate |
| `bounce` | spring damping, 0 = critically damped, 1 = springy |
| `colour` | plate base colour |

Every setting, plus the brush size and camera angle, lives in the URL hash — an
arrangement you like is just a link.

## How it is put together

- `src/layout.js` — the path. One arc-length parameterisation covers row,
  arc, ring and helix, plus the framing data the camera needs.
- `src/material.js` — the plate surface: matte terracotta under a thin satin
  coat, warm sheen at grazing angles, and a procedural map of fine scratches
  and mottle so it reads as cast rather than polished.
- `src/environment.js` — a procedurally painted equirectangular studio
  environment (mostly dark with one dominant softbox, which is what keeps the
  colour saturated instead of washing out), the screen-space gradient backdrop,
  and the lights, whose positions and shadow frustum refit to the layout.
- `src/main.js` — instancing, picking, springs, the render pipeline, and the loop.

The pipeline is a multisampled `EffectComposer` (without MSAA on the composer
target the scene resolves at 1x and every plate edge crawls), then GTAO, a light
bloom, and an output pass carrying ACES and the colour-space conversion. The
lighting is deliberately lopsided: the shadow-casting directional light is the
dominant source, because an area light doing most of the work looks flat and
shadowless no matter how good the shadow map is. A warm low light stands in for
the inter-reflection between plates that rasterising cannot produce.

All the plates are one `InstancedMesh`, so the count is free. Picking does not
raycast triangles: a plate projects to an ellipse on screen, and the cursor is
over it when its offset expressed in that ellipse's basis lands inside the unit
circle — exact at any camera angle, and cheap enough to run every frame.

## The plate

`public/plate.glb` is exported from `~/Desktop/dinner plate.blend` — the `Circle`
mesh with its subdivision modifier applied at level 2 (3,328 quads), centred on
its bounding box, Y-up, materials stripped since the shading is done in three.

To re-export after editing the blend:

    blender -b "dinner plate.blend" --python-expr "..."

See the export snippet in git history, or just apply the modifier, centre the
origin, and export a GLB with `+Y up` and no materials.

## Presets

The hash carries everything, so these are just links:

- helix, close to the stacked reference —
  `#count=40&spread=0.3&curve=1&rise=6&tilt=25&thick=2&brush=3&bounce=0.55&color=cf5325`
- tight ring — `#count=44&spread=0.26&curve=1&rise=0&tilt=45&thick=2.4`
- straight row — `#count=20&spread=0.42&curve=0.06&rise=0&tilt=22&thick=2`

## Where the renderer stops

This is rasterised, so there is no global illumination: light does not actually
bounce between the plates. That is the remaining gap against a Cycles render,
and it is faked here with a warm bounce light plus AO. If it needs to close,
the answer is path tracing (`three-gpu-pathtracer`) running while the scene is
idle and dropping back to the raster path the moment anything moves.
