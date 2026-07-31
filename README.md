# Plate Flow

A dinner plate, repeated along a path in 3D, lit like a studio render. Drag a
plate and it pulls; its neighbours interpolate along with it.

**[typograaf.github.io/plate-flow](https://typograaf.github.io/plate-flow/)**

    npm install
    npm run dev

The build goes to `docs/` and is committed, because Pages serves a folder
straight out of the branch — there is no build step on the other end, so the
built files are the deployment:

    npm run build && git add docs && git commit && git push

Every asset URL is relative, so the page runs from wherever it is served. Not
from githack, though: it puts an interstitial in front of any top-level HTML
document, being built for serving assets *to* a page rather than being one.

## The interaction

- **Drag a plate** — it follows the cursor along its vertical axis, up or down,
  and **stays where you leave it**, so the sequence can be sculpted a stroke at
  a time rather than only poked. The plate tracks the closest approach between
  the cursor ray and that axis, so it stays under the grab point at any camera
  angle or zoom rather than drifting off with a scaled pixel delta. `reset
  positions` returns the displacements to zero and leaves the camera alone.
- **Shift-scroll** — resizes the brush. The brush is measured along the
  sequence, not in space, so what moves with a dragged plate is its neighbours
  in index order and the crest follows the row.
- **Scroll** — zooms. Zoom is kept as a multiple of the framing distance, so
  changing the arrangement refits the camera without throwing away how far in
  you had come.
- **Drag the background** — orbits. **Shift-drag** pans the camera off centre,
  which is how you frame something other than the middle of the row.

Displacement is a raised-cosine bell over the brush width, so the row moves as a
smooth wave rather than a block. Each plate runs its own spring — `bounce` sets
the damping ratio, from a dead-stop settle to a loose overshoot.

## Controls

| | |
|---|---|
| `object` | plate, or a sheet of paper in A-series proportion — a shortcut to either end of `change` |
| `change` | scrubs between the two: 0 a stack of paper, 1 a stack of plates, empty in the middle |
| `seconds` | how long `play` takes to run the change |
| `ease` | the easing curve, as a cubic bezier: `x1, y1, x2, y2`, the same four numbers Figma and CSS take |
| `grow` | how much of an object's arrival shows as size: 0 it pops in whole, 1 it comes all the way up from nothing |
| `curl` | how far the sheets bend; paper only |
| `twist` | progressive spin along the sequence, so the stack fans |
| `count` | how many in the sequence (8–96) |
| `spread` | spacing along the path, as a fraction of the plate diameter — below ~0.3 they fuse into a tube |
| `curve` | morphs the path: 0 is a straight row, 0.5 a half turn, 1 a closed ring |
| `rise` | vertical climb from the first plate to the last; with `curve` at 1 this makes a helix |
| `tilt` | plate lean about the path |
| `thickness` | scales the plate through its own axis; for paper it rebuilds the sheet, since scaling would flatten the curl too |
| `brush` | how far the wave reaches either side of the dragged plate |
| `bounce` | spring damping, 0 = critically damped, 1 = springy |
| `key` | key light intensity |
| `angle` | where the key sits around the scene, in degrees |
| `height` | how high the key sits, in degrees |
| `softness` | source size and shadow blur together |
| `warmth` | key colour, cool blue through warm amber |
| `ambient` | how much the environment fills the shadows |
| `exposure` | tone-mapping exposure |
| `bounces` | light bounces the tracer follows; fewer converges faster |
| `denoise` | edge-aware filter over the traced image |
| `lines` | off, lines only, or lines over the render |
| `width` | line thickness, in pixels of the render |
| `edges` | silhouette sensitivity — where a surface ends |
| `creases` | crease sensitivity — where a surface folds |
| `min length` | drops anything too short to be a line, which is also what stops the flicker |
| `ink` | line colour |
| `plates` (colour) | plate base colour |
| `roughness` | surface finish, from near-mirror to fully matte |
| `detail` | strength of the cast-surface scratches and mottle |
| `backdrop` | background colour; the interface flips to light-on-dark when it gets dark |
| `trace` | path-trace once nothing has moved for a moment |

## The change

`play` runs the sequence from one stack to the other: the sheets go from x to
zero, then the plates grow from zero back to x. `change` is the same thing as a
slider, so any point in it can be held and rendered, and the `object` select
jumps to one end or the other.

Both stacks exist at once, standing in the same slots. Neither could be the
other repainted, because the crossover has sheets and plates in the same frame —
so there are two pools of meshes and two materials, and what varies is how much
of each is *there*. The tracer and the shadow pass walk only what is visible, so
the stack that is not there costs nothing beyond the meshes sitting in the graph.

The change *is* a count running down and back up, so the shape of it is the
shape of that count travelling. The count is fractional, and its fraction is
exactly the object on the boundary and how far through its own turn it is —
which object that is falls out of the count rather than needing a schedule of
its own. `grow` is how much of that turn shows as size: at 0 an object is
simply there or not, at 1 it comes the whole way up from nothing, and in
between it appears part-grown and finishes.

It runs **down the frame and back up it**: sheets go from the top down, plates
arrive from the bottom up, both stacks keeping their lowest slots so that both
halves pivot on the same place. The order is by where each object sits *on
screen*, not by its place in the sequence and not by world height — orbit
underneath and what was the top is now the bottom, and it has to still read as
running downwards.

It is measured at the **slot**, not at the object standing in it. Displacement
is a separate gesture and must not reorder the change: pull one sheet up out of
the middle of the stack and it is still the middle of the stack it leaves from,
rather than jumping the queue for being the highest thing on screen. The idle
drift is excluded for the same reason — an order that bobbed with it would
shuffle itself while nothing was happening.

## Easing

`ease` takes a cubic bezier written the way Figma and CSS write it — the two
control points of a curve from (0,0) to (1,1), `0.86, 0, 0.18, 1` by default.
Paste four numbers in from a design file, or a whole `cubic-bezier(…)`, and the
panel draws the curve underneath so a typo is visible rather than just a change
that feels wrong. A string that does not parse turns the field red and leaves
the curve in use alone.

`x` is clamped to 0..1, because outside it the curve doubles back and time runs
backwards. `y` is left alone, which is what lets a curve overshoot its end and
come back.

The curve is read **once, across the whole run**, and the two halves are cut out
of what it gives. Easing each half separately would run the curve twice: a deep
ease would slow to a stop at the empty middle and start again, and one motion
would read as two.

Reading it is a root find. The curve is parametric, so the x you have is not the
t it is drawn by, and y cannot be had without solving for t first. Newton gets
there in two or three steps wherever the curve is steep — and a deep ease is
flat at both ends, where the derivative says nothing useful, so a bisection
finishes those.

Spacing and the camera fit are taken from **both** objects rather than from
whichever is currently in the sequence. Deriving them from the current one would
shift every slot the moment the change crossed the middle, and nothing moving is
the whole point. Picking still uses the real shape of whichever the sequence is
mostly made of — an ellipse for a plate, a rectangle for a sheet — and skips
slots standing empty.

Measured as the share of frame the objects cover, stepping `change` across the
**whole** run in twentieths:

| `ease` | coverage, % |
|---|---|
| `0, 0, 1, 1` | 10.4 9.7 8.8 7.9 6.9 5.9 4.9 3.9 2.7 1.8 **0** 1.2 2.0 2.7 3.3 4.1 4.8 5.4 6.0 6.7 7.1 |
| `0.86, 0, 0.18, 1` | 8.2 8.3 8.3 8.3 8.4 8.1 7.7 7.3 5.9 4.5 **0.3** 3.7 5.4 6.3 7.0 7.3 7.3 7.5 7.5 7.5 7.5 |

An even rate against a hold, one quick middle spanning the crossover, and a
settle — one motion with the empty frame inside it, not two motions either side
of it. And the height of what is left runs down the frame through the paper half
and back up it through the plates, 0.44 → 0.51 → 0.43 of the way down.

Stepping finely enough to resolve a single object arriving, `grow` does what it
claims — the same crossing, in coverage per step:

| `grow` | |
|---|---|
| 0 | 0 0 0 0 0 0 **0.41** 0 0 0 0 0 |
| 0.35 | 0.01 0.04 0.01 0.01 0 0 **0.15** 0 0 0.01 0.01 0.01 |
| 1 | 0.04 0.09 0.03 0.04 0.02 0.03 **0** 0 0 0 0 0 |

A step and nothing else, a smaller step with a ramp around it, and a ramp with
no step at all.

## Export

`render` in the panel saves a PNG at whatever size and aspect you set, with the
backdrop dropped for a transparent alpha channel if `alpha` is on.

`engine` picks which renderer draws it, independently of what the live view is
doing. The path tracer is the one that resolves bounced light and costs seconds
to minutes; the rasteriser is the live view and costs a frame. Oversampling,
framing and transparency work the same either way — measured on the same scene,
raster took 2.8s against 26s traced.

One difference: a transparent raster export drops bloom. Bloom writes alpha
across the whole frame, so an alpha export came out with roughly an eighth of an
alpha everywhere the backdrop used to be, and glow has nowhere to land without a
background behind it anyway. The traced path is unaffected, since its own quad
overwrites the frame. It is not a
screenshot: an export is the one moment nothing has to stay interactive, so it
spends what the live view cannot. The frame is rendered at `oversample` times
the output size, the full sample budget is spent, and the image is scaled down
on the way out.

Transparency is a background question, not an environment one. Dropping
`scene.background` leaves the plates lit exactly as they were — the environment
still lights them and still shows in their reflections — while rays that hit
nothing come back with no alpha instead of backdrop colour.

`aspect` also reframes the live view, letterboxed into the window, so what you
compose is what you export.

That downscale is the point. Averaging several independent per-pixel estimates
into every output pixel is a noise reduction in its own right, and a cheap one.
Measured at a fixed 60 samples with the denoiser off, rendering large and
scaling back to window size:

| oversample | noise |
|---|---|
| 1x | 7.52 |
| 2x | 4.67 |
| 3x | 3.91 |

Against the metric's structural floor of about 2.6, that is close to the
theoretical 2x and 3x reduction — so 2x oversampling is worth roughly four
times the samples, and 3x about nine times. `render` becomes `cancel` while it
works, and interaction is frozen so nothing moves under it. The oversample is
clamped to the driver's texture limit.

## Lines

Outlines are not a shading problem, so the line pass does not touch the lit
render. The scene is drawn once more with a normal material into a target that
also keeps its depth, and the lines are found afterwards in those two buffers: a
jump in depth is a silhouette, a turn in the normal is a crease. Doing it in
screen space rather than from the geometry is what makes silhouettes come out
view-dependent and correct — the outline of a curled sheet is not an edge that
exists anywhere in its mesh.

The detector answers with a *strength*, not a stroke, and drawing that directly
gives lines that fade in and out and taper away wherever the signal weakens. So
it is thresholded to a hard one-pixel mask, and the mask is then grown by a
fixed radius. Growing a mask by a disc is what makes every stroke the same
width regardless of how strong its edge was, and it rounds the ends and corners
for nothing — the end of a dilated line *is* a half-disc.

The growth is a Euclidean distance transform, which is separable: the least
dx² + dy² over a square window is the least dy² added to the least dx² of each
row. Two cheap one-dimensional passes rather than a quadratic one, and exact
rather than an approximation to a disc. `width` is in pixels and is scaled by
the export oversample, so a stroke keeps its weight in the saved image.

Two things the first version got wrong, both worth keeping in mind if the
thresholds are ever retuned:

- **Scale.** The interesting depth jumps span orders of magnitude, from the step
  between two overlapping sheets to the drop to the background. Answering them
  linearly either loses every interior line or floods the frame, so the test is
  relative to the distance at that pixel and shaped by a knee.
- **A knee, not a slope.** An edge is a discontinuity. A smoothly curved surface
  has a depth gradient and a turning normal at every pixel, so responding in
  proportion paints the whole object grey instead of drawing its edges.
- **The second difference, not the first.** A flat surface seen at a grazing
  angle has a large depth gradient and no edge anywhere on it, so testing the
  gradient marks it along its whole length — which is where the speckle came
  from. The second difference cancels any constant slope at any angle and
  answers only to the break in the surface.
- **Decide it with hysteresis, on a smoothed signal.** A hard threshold on a
  value that varies pixel to pixel dithers along every edge that sits near it —
  runs of dots where the detector keeps changing its mind. The strength is
  averaged over its neighbours before the decision, and the decision is taken
  the way an edge detector normally would: clearly-an-edge pixels are kept
  outright, marginal ones only where they touch a clear one. An isolated dot is
  only ever a marginal pixel on its own, so it goes; a marginal run along a real
  edge is kept and joined up.
- **Close the gaps morphologically.** At tight spacing the objects genuinely
  interpenetrate, and the intersection curve is a real edge that happens to be
  razor thin — the detector finds it in pieces because it is thinner than a
  pixel in places. No amount of thresholding joins those pieces up. The mask is
  dilated by the stroke half-width plus a margin and then eroded by the margin,
  which bridges gaps shorter than twice it and leaves the stroke the width that
  was asked for. Both halves reuse the same separable distance transform, once
  against the mask and once against its complement.
- **Decide the threshold on a finer grid.** Turning a strength into a mask is a
  hard decision, so at one sample per pixel it alternates on and off along any
  edge sitting near the threshold, and the strokes come out broken and
  pixelated. The line pass runs at twice the display resolution and the distance
  field is read back bilinearly, which is the one thing that downsamples
  gracefully. An export skips it, since its buffer is already oversampled.

**Stability.** Near-tangent surfaces sit right at the detector's threshold, and
while anything moves they cross it back and forth — specks that blink in and
out. Two things settle it. The idle drift stops while lines are on, so they are
found in a still scene. And `min length` drops anything too short to be a line,
which is what those marginal detections always are. Measuring the length of a
component properly would mean labelling connected components, which is not cheap
on a GPU, but how much mask lies *near* a pixel says nearly the same thing: a
long line crossing a window fills a diameter of it, a fragment only contributes
its own length. Two separable passes, then a threshold — normalised by the local
thickness, since smoothing and hysteresis leave the mask two or three pixels
wide and a raw count would measure that as much as length.

Lines export like anything else, and `lines only` with `alpha` gives line art on
a transparent background, antialiased by the oversample.

## Vector

Setting the export `format` to `svg lines` writes paths instead of pixels.

The mask is already what a tracer wants: a one-pixel skeleton, not a filled
shape. So the walk follows that skeleton and emits **centrelines**, which keeps
the stroke width a property of the path — editable afterwards, and round-capped
by SVG itself. Handing the drawn stroke to an image tracer instead would return
the *outline* of every line, two filled paths each, with no width to change.

The vector path does more to the mask than the drawn one does, because a curve
needs things a pixel does not:

- **Thinning, by Zhang–Suen.** The mask is two or three pixels wide, and walking
  a band that wide gives several parallel chains per line — the drawing comes
  out furry. Suppressing non-maxima across the ridge is the obvious fix and the
  wrong one: it is a per-pixel test with no way to promise the result stays
  joined up, and on a diagonal ridge it removes alternate pixels and draws a
  dashed line. Zhang–Suen only removes a pixel when doing so cannot disconnect
  its neighbourhood.
- **Junctions found by crossing number, not neighbour count.** On an
  eight-connected skeleton a line stepping diagonally has three neighbours at
  every step of its staircase, so counting neighbours calls every step a
  junction. Counting separate runs of neighbours gives one for an end, two along
  a line, three at a real junction.
- **A moving average before simplifying.** Thinning steps between whole pixels,
  so a smooth arc arrives as a staircase with a pixel of jitter on it, and
  Douglas–Peucker keeps that jitter as genuine detail.

Chains are then thinned by Douglas–Peucker and written as quadratic segments
through the midpoints, so a staircase of pixels comes back as a curve. The walker steps
over short breaks, but only towards where the chain was already heading — a gap
along a line lies ahead of it, and the space between two parallel lines lies to
the side, so that one never gets crossed. Runs too short to be a line are
dropped rather than exported as dots.

None of the shading matters here, so `engine` is ignored and there is nothing to
accumulate: it is one frame and a walk over the mask. `min length` applies here
too, in both places — the mask filter removes short components before the walk,
and the walk drops any run still too short to be worth a path. At high
sensitivities that takes the same view from 471 paths to 275 with the file size
unchanged, which is short fragments going and long lines staying.

## Settings

Everything above, plus the camera angle and zoom, round-trips through one
string. It lives in three places at once:

- the **URL hash**, so an arrangement you like is a link
- **localStorage**, so a bare reload comes back the way you left it
- the **settings field** at the bottom of the panel — `copy` puts the full URL
  on the clipboard, and pasting a string (or a whole URL) into the field and
  pressing enter puts the scene back, camera included

The default lighting aims at the reference the tool was built from: a warm key
behind and to the left at about 35°, which is what puts a bright edge on every
plate and drops a shadow across the one behind it, with the ambient held low so
those separations stay dark.

## How it is put together

- `src/layout.js` — the path. One arc-length parameterisation covers row,
  arc, ring and helix, plus the framing data the camera needs.
- `src/shapes.js` — the objects. Each reports its own half-extents, so picking
  works off the real shape: a plate picks against a projected ellipse, a sheet
  against a projected rectangle. Spacing and the camera fit take the larger of
  the two, so a slot stays put whichever is standing in it.

A sheet is a subdivided surface pushed into shape by a height function and then
given thickness by repeating it underneath and stitching the rim.

The height function is the whole thing. Paper is a **developable surface** — it
bends in one direction at a time, because the fibres do not stretch. Curve it in
both at once and the eye reads rubber or thin plastic immediately, which is what
an early version did with a term in both u and v. So the bend runs about one
axis, its rate drifts slowly along the other so the sheet is faintly conical
rather than a clean cylinder, and the only cross-wise movement is a small ripple
near the free edges — cockle, which is what paper does after it has taken up and
lost moisture.

The sheet is A-series, so its width is 210mm and one world unit is 100mm.
Office paper is about a tenth of a millimetre — 0.001 units, thin enough that
the edge all but disappears, which is exactly how paper looks. An early version
was seven times that and read as card. Thickness is baked into the geometry
rather than applied as a Y scale on the mesh, because scaling Y would squash
the curl along with it and a thinner sheet would also be a flatter one.

Paper also passes light. `transmission` is on for the sheet material and off for
the china one, which is most of why a sheet with a lit one behind it glows along
the overlap instead of going flat grey. Each shape carries a pool of six variants handed out
by index, nudged and rotated slightly against each other, because identical
copies read as one stamp repeated down the row and a hand-stacked pile is never
flush.
- `src/material.js` — the two surfaces, off one texture: china under a thin
  satin coat, warm sheen at grazing angles, and a procedural map of fine
  scratches and mottle so it reads as cast rather than polished; and paper,
  which is the same surface with transmission on and the sheen off.
- `src/environment.js` — a procedurally painted equirectangular studio
  environment (mostly dark with one dominant softbox, which is what keeps the
  colour saturated instead of washing out), the screen-space gradient backdrop,
  and the lights, whose positions and shadow frustum refit to the layout.
- `src/main.js` — the plates, picking, springs, both render paths, and the loop.

## Two renderers

While anything is moving, the scene rasterises: a multisampled `EffectComposer`
(without MSAA on the composer target the scene resolves at 1x and every plate
edge crawls), then GTAO, a light bloom, and an output pass carrying ACES and the
colour-space conversion.

Once nothing has moved for a third of a second, `three-gpu-pathtracer` takes
over and accumulates samples until you touch something again. It keeps
rasterising underneath and cross-fades its result in, so the hand-off reads as
sharpening rather than a cut. The idle drift stops while it converges — it needs
something static to accumulate on.

Each path needs its own light rig for the same look. Rasterising, the
shadow-casting directional light has to dominate, since an area light doing most
of the work leaves the image flat and shadowless, and an extra warm light stands
in for inter-reflection. Path tracing, the environment is a real light source,
shadows come out soft on their own, and light genuinely bounces — so the fakes
come off and the hard key drops right back, or everything doubles up.

Three things that cost time and are easy to trip over again:

- The path tracer reads environment pixels directly to build its
  importance-sampling tables, so the environment has to be a `DataTexture`. A
  `CanvasTexture` has no `image.data` and throws.
- It shades a **clearcoated** material black. That is the obvious way to get a
  glaze, and it silently produces black plates; the glaze here comes from low
  roughness and sheen instead.
- `InstancedMesh` is not expanded by the BVH builder, so the plates are
  separate meshes. At this count the draw calls cost nothing.
- The BVH builder spawns a worker with `new Worker(new URL(...))` from inside
  `three-mesh-bvh`. Vite's dependency pre-bundling rewrites those files into
  `.vite/deps`, where that URL no longer resolves, so the worker fails to
  construct — **in dev only**, which is where it is least likely to be caught.
  `vite.config.js` excludes the package from pre-bundling. On top of that the
  worker is proved once at startup against a throwaway box: if it does not
  answer, builds fall back to the main thread, because `setSceneAsync` requires
  a worker and a broken one leaves the promise unsettled forever.

Picking does not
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
  `#count=40&spread=0.3&curve=1&rise=6&tilt=25&thick=2&brush=3&bounce=0.55`
- tight ring — `#count=44&spread=0.26&curve=1&rise=0&tilt=45&thick=2.4`
- white on near-black — `#count=20&spread=0.42&curve=0.06&tilt=22&color=f2f0ec&bg=2b2f33`

## Denoising

Noise in a path traced image falls as roughly one over the square root of the
sample count, so the last of it is very expensive to buy. The `denoise` control
runs an edge-aware bilateral filter over the traced result on its way to the
canvas, which makes the first few hundred samples usable instead of a
sandstorm. Its strength eases off as the estimate improves — but slowly. An
earlier version faded it out by 220 samples on the assumption the image was
converged; measured against a still frame it plainly is not, and a filter that
has already switched itself off cannot help.

Two things measured at ~460 samples, by median high-frequency deviation over
the plates (lower is smoother, and the numbers only compare within a fixed
sample count):

| | noise |
|---|---|
| no denoise | 4.48 |
| denoise, fading out by 220 samples | 3.85 |
| denoise, long tail | 3.15 |
| long tail + `filterGlossyFactor` at 1 | 2.65 |

That last one is the surprise: raising the glossy filter barely moves the raw
number, because the median ignores sparse fireflies — but fireflies are exactly
what a bilateral filter cannot remove, since it reads them as edges. Take them
out at the source and the denoiser gets much further. Bounce depth, ambient
level and roughness made no measurable difference to noise at all.

This is not what Blender does. Blender uses Open Image Denoise, a trained
network that takes albedo and normal buffers alongside the colour and is far
better at low sample counts, particularly with fireflies, which a bilateral
filter treats as edges and preserves. There is a port — `oidn-web` — that runs
the same weights through TensorFlow.js on WebGPU. It would mean a WebGPU
requirement, the TFJS runtime, and a weights file of several megabytes, plus a
readback from the WebGL target on every denoise. Worth it if the still image is
the point; not done here.

## Cost

Path tracing is the expensive part. Samples render at reduced scale on high-DPI
displays and in four tiles, so no single frame blocks for long. The BVH is
rebuilt only when the plates have actually moved, on a worker, and a rebuild
that is superseded by new input is thrown away rather than finished. Turn
`trace` off in the panel to stay on the raster path.

On the raster side the shadow map is 2048 and the AO runs eight samples: both
are blurred enough afterwards that the larger settings only cost frames.
