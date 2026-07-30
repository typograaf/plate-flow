# Plate Flow

A dinner plate, repeated along a path in 3D, lit like a studio render. Hover a
plate and it lifts; scroll to change how many of its neighbours come up with it.

    npm install
    npm run dev

## The interaction

- **Hover** — the plate under the cursor is displaced straight up.
- **Scroll** — resizes the brush. Up widens it, down narrows it. The brush is
  measured along the sequence, not in space, so the plates that rise are the
  hovered plate's neighbours in index order and the crest follows the row.
- **Drag** — orbits the camera. The wheel is spent on the brush, so there is no
  zoom; the camera refits itself whenever the arrangement changes.

Displacement is a raised-cosine bell over the brush width, so the row lifts as a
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
| `lift` | displacement height at the centre of the brush |
| `bounce` | spring damping, 0 = critically damped, 1 = springy |
| `colour` | plate base colour |

Every setting, plus the brush size and camera angle, lives in the URL hash — an
arrangement you like is just a link.

## How it is put together

- `src/layout.js` — the path. One arc-length parameterisation covers row,
  arc, ring and helix, plus the framing data the camera needs.
- `src/material.js` — the plate surface: glossy clearcoat over a saturated red,
  a little transmission so thin rims glow, and a procedural speckle map standing
  in for the glitter in the reference.
- `src/environment.js` — a procedurally painted equirectangular studio
  environment (mostly dark with two soft sources, which is what keeps the reds
  from washing out), the screen-space gradient backdrop, and the key light whose
  shadow frustum refits to the layout.
- `src/main.js` — instancing, picking, springs, and the loop.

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
