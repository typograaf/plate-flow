import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { GTAOPass } from "three/examples/jsm/postprocessing/GTAOPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { WebGLPathTracer, DenoiseMaterial } from "three-gpu-pathtracer";
import { ParallelMeshBVHWorker } from "three-mesh-bvh/src/workers/ParallelMeshBVHWorker.js";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";

import {
  buildEnvironment,
  buildBackdrop,
  setBackdropColor,
  buildLights,
  applyLighting,
  fitLights,
} from "./environment.js";
import { buildMaterials } from "./material.js";
import { computeLayout, layoutBounds, defaultView } from "./layout.js";
import { plateShape, paperShape } from "./shapes.js";
import { LinePass } from "./lines.js";
import { traceMask, buildSVG } from "./trace.js";

const MAX_PLATES = 96;
const UP = new THREE.Vector3(0, 1, 0);

const params = {
  morph: 1, // 0 a stack of paper, 1 a stack of plates, between them the change
  seconds: 3.2, // how long the change takes to play
  ease: "0.86, 0, 0.18, 1", // the easing curve, as Figma and CSS write it
  grow: 0.35, // 0 an object pops in whole, 1 it grows the whole way from nothing
  curl: 0.5,
  twist: 0,
  count: 20,
  spread: 0.42,
  curve: 0.06,
  rise: 0,
  tilt: 22,
  thick: 2.0,
  brush: 3,
  bounce: 0.55,
  key: 4.2,
  angle: -125,
  height: 35,
  softness: 0.4,
  warmth: 0.64,
  ambient: 0.48,
  exposure: 1.0,
  bounces: 4,
  denoise: 0.7,
  roughness: 0.3,
  detail: 0.35,
  aspect: 0,
  width: 2400,
  over: 2,
  shots: 1500,
  alpha: 1,
  engine: 0, // 0 path traced, 1 raster
  format: 0, // 0 png, 1 svg
  lines: 0, // 0 off, 1 lines only, 2 lines over the render
  lineWidth: 1,
  edges: 0.5,
  creases: 0.6,
  minLine: 14,
  ink: "#141a1e",
  trace: 1,
  color: "#f2f0ec",
  bg: "#d9dbdc",
};

const BRUSH_MIN = 0;
const BRUSH_MAX = 16;

/* Camera state carried in the URL, if the link had any. */
const view = { az: null, pol: null, zoom: 1 };
/* Where the camera has been panned to, relative to the layout centre. Kept
   separately or a rebuild would snap the framing back to the middle. */
const panOffset = new THREE.Vector3();

// ---------------------------------------------------------------- renderer --

const canvas = document.getElementById("stage");
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: false,
  alpha: true, // so an export can drop the backdrop and keep an alpha channel
  preserveDrawingBuffer: true, // so the canvas can be read back to save it
});
renderer.setClearColor(0x000000, 0);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, window.innerWidth / window.innerHeight, 0.5, 400);
camera.position.set(1.5, 3.4, 10.5);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.075;
/* Panning is on, and OrbitControls already pans on shift-drag or right-drag of
   its own accord — remapping the left button to PAN on shift only inverts that,
   because it applies the same modifier again on top. */
controls.enablePan = true;
controls.screenSpacePanning = true;
controls.rotateSpeed = 0.55;
controls.zoomSpeed = 0.8;
controls.minPolarAngle = 0.25;
controls.maxPolarAngle = Math.PI - 0.35;

buildEnvironment(scene);
const backdrop = buildBackdrop(scene, params.bg);
const lights = buildLights(scene);

/* Multisampled target: without it the composer resolves the scene at 1x and
   every plate edge crawls. */
const renderTarget = new THREE.WebGLRenderTarget(
  Math.floor(window.innerWidth * renderer.getPixelRatio()),
  Math.floor(window.innerHeight * renderer.getPixelRatio()),
  { type: THREE.HalfFloatType, samples: 4 }
);
const composer = new EffectComposer(renderer, renderTarget);
composer.addPass(new RenderPass(scene, camera));

/* Ground-truth ambient occlusion, standing in for the light the raster path
   cannot bounce. Radius spans a couple of plates so depth inside the stack
   darkens, rather than only the hairline contacts. */
const gtao = new GTAOPass(scene, camera, window.innerWidth, window.innerHeight);
gtao.output = GTAOPass.OUTPUT.Default;
gtao.blendIntensity = 1.0;
gtao.updateGtaoMaterial({
  radius: 3.0,
  distanceExponent: 1.0,
  thickness: 2.5,
  scale: 1.35,
  samples: 8,
  screenSpaceRadius: false,
});
gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 4, rings: 2, samples: 8 });
composer.addPass(gtao);

const bloom = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth, window.innerHeight),
  0.14,
  0.8,
  0.95
);
composer.addPass(bloom);
composer.addPass(new OutputPass());

/**
 * The path tracer takes over once nothing has moved for a moment. It keeps
 * rasterising underneath and cross-fades its own result in on top, so the
 * hand-off is a sharpening rather than a cut.
 */
const pathTracer = new WebGLPathTracer(renderer);

/*
 * The BVH builder runs in a worker, which is a `new Worker(new URL(...))` deep
 * inside a dependency — the kind of thing a bundler or dev server can quietly
 * get wrong. When it does, the build promise never settles and the tool sits on
 * "preparing path trace" forever with nothing to show for it. So the worker is
 * proved once, on a throwaway box, before anything depends on it; if it does
 * not answer, builds happen on the main thread instead.
 */
const workerProbe = (async () => {
  let worker;
  try {
    worker = new ParallelMeshBVHWorker();
  } catch (error) {
    console.warn("Plate Flow: BVH worker unavailable, building on the main thread", error);
    return false;
  }

  const probe = new THREE.BoxGeometry();
  try {
    await Promise.race([
      worker.generate(probe, { maxLeafTris: 1 }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("no response")), 4000)),
    ]);
    pathTracer.setBVHWorker(worker);
    return true;
  } catch (error) {
    console.warn("Plate Flow: BVH worker did not answer, building on the main thread", error);
    worker.dispose();
    return false;
  } finally {
    probe.dispose();
  }
})();
pathTracer.filterGlossyFactor = 1.0;
// on a 2x display a full-resolution sample is four times the work, which is
// long enough per frame to feel like a stall — trade a little sharpness back
pathTracer.renderScale = Math.min(1, 1.5 / renderer.getPixelRatio());
pathTracer.tiles.set(2, 2);
pathTracer.minSamples = 2;
pathTracer.fadeDuration = 450;
pathTracer.dynamicLowRes = true;
pathTracer.lowResScale = 0.35;
pathTracer.rasterizeScene = true;
pathTracer.rasterizeSceneCallback = () => composer.render();

/*
 * Edge-aware denoise on the way to the canvas. It is a bilateral filter, not
 * the trained network Blender uses, but noise falls as roughly 1/sqrt(samples)
 * and this buys back the first few hundred — so the early frames are usable
 * instead of a sandstorm. Strength eases off as the estimate improves, or it
 * would keep smearing detail long after the noise has gone.
 */
const denoiseMaterial = new DenoiseMaterial({
  map: null,
  blending: THREE.NoBlending,
  premultipliedAlpha: renderer.getContextAttributes().premultipliedAlpha,
  transparent: true,
});
const denoiseQuad = new FullScreenQuad(denoiseMaterial);

pathTracer.renderToCanvasCallback = (target, r, quad) => {
  const autoClear = r.autoClear;
  r.autoClear = false;

  if (params.denoise > 0.001) {
    // eases off as the estimate improves, but slowly: sampling noise is still
    // clearly there at several hundred samples, and a filter that has already
    // switched itself off cannot help with it
    const fade = THREE.MathUtils.clamp(1 - pathTracer.samples / 1500, 0.32, 1);
    const strength = params.denoise * fade;
    denoiseMaterial.map = target.texture;
    denoiseMaterial.opacity = quad.material.opacity;
    // the library switches the quad's blending during its fade-in; match it or
    // the cross-fade from the raster image breaks
    denoiseMaterial.blending = quad.material.blending;
    denoiseMaterial.sigma = 1 + strength * 4.5;
    denoiseMaterial.threshold = 0.02 + strength * 0.09;
    denoiseMaterial.kSigma = 1;
    denoiseQuad.render(r);
  } else {
    quad.render(r);
  }

  r.autoClear = autoClear;
};

const linePass = new LinePass();

/** Lines replace the frame when they are the whole picture, else they go over it. */
function drawLines() {
  linePass.render(renderer, scene, camera, {
    onlyLines: Math.round(params.lines) === 1,
    transparent: exporting && params.alpha >= 0.5,
    // an oversampled export renders more pixels per output pixel, so the
    // stroke has to grow with it or it comes out proportionally finer
    width: params.lineWidth * exportOversample,
    minLength: params.minLine * exportOversample,
    depth: params.edges,
    normal: params.creases,
    lineColor: params.ink,
    bgColor: params.bg,
  });
}

const IDLE_MS = 320;
let mode = "live"; // "live" | "tracing"

let geoDirty = true; // plate transforms changed since the last BVH build
let camDirty = true;
let idleSince = 0;
let buildToken = 0;
/* Declared up here with the rest of the render state: markChanged reads it, and
   control bindings run their callbacks while wiring up, before the export
   section below has been evaluated. */
let exporting = false;

// ------------------------------------------------------------------ plates --

const materials = buildMaterials(params.color, params.roughness, params.detail);

const restPos = Array.from({ length: MAX_PLATES }, () => new THREE.Vector3());
const restQuat = Array.from({ length: MAX_PLATES }, () => new THREE.Quaternion());
const livePos = Array.from({ length: MAX_PLATES }, () => new THREE.Vector3());
const lift = new Float32Array(MAX_PLATES);
const liftVel = new Float32Array(MAX_PLATES);
const drift = new Float32Array(MAX_PLATES); // the idle float, kept for the frame
const target = new Float32Array(MAX_PLATES);
/* Where each plate has been left. A drag adds to this and stays there, so the
   sequence can be sculpted rather than only poked. */
const offset = new Float32Array(MAX_PLATES);

/*
 * Separate meshes rather than one InstancedMesh: the BVH the path tracer builds
 * does not expand instances, and a few hundred draw calls cost nothing here.
 *
 * Two stacks, standing in the same slots. The change from one to the other has
 * both on screen at once, so neither can be the other repainted — but the tracer
 * and the shadow pass only walk what is visible, so a stack that is not there
 * costs nothing beyond the meshes sitting in the graph.
 */
const stacks = [
  {
    name: "paper",
    group: new THREE.Group(),
    meshes: [],
    material: materials.paper,
  },
  {
    name: "plate",
    group: new THREE.Group(),
    meshes: [],
    material: materials.plate,
  },
];
for (const stack of stacks) scene.add(stack.group);

const shapes = {};
const FALLBACK = { variants: [], radiusX: 1.07, radiusZ: 1.07, round: true };

/* One spacing and one extent for the whole sequence, taken from both objects
   rather than from whichever is currently in it. Deriving them from the current
   object would shift every slot the moment a change crossed the middle, and
   nothing moving is the entire point. */
const sequence = { diameter: 2.14, extent: 1.07 };
let loaded = false;
let hovered = -1;

const tmpQuat = new THREE.Quaternion();
const tiltAxis = new THREE.Vector3(1, 0, 0);

/** Which object governs picking: whichever the sequence is mostly made of. */
function activeShape() {
  if (!loaded) return FALLBACK;
  return params.morph >= 0.5 ? shapes.plate : shapes.paper;
}

// resolved against wherever the page is served from, not the domain root
new GLTFLoader().load(new URL("plate.glb", document.baseURI).href, (gltf) => {
  let geometry = null;
  gltf.scene.traverse((o) => {
    if (o.isMesh && !geometry) {
      o.updateWorldMatrix(true, false);
      geometry = o.geometry.clone();
      geometry.applyMatrix4(o.matrixWorld);
    }
  });
  if (!geometry) return;

  shapes.plate = plateShape(geometry);
  shapes.paper = paperShape(params.curl, params.thick);

  sequence.diameter = Math.max(shapes.plate.radiusX, shapes.paper.radiusX) * 2;
  sequence.extent = Math.max(
    shapes.plate.radiusX,
    shapes.plate.radiusZ,
    shapes.paper.radiusX,
    shapes.paper.radiusZ
  );

  for (const stack of stacks) {
    const variants = shapes[stack.name].variants;
    for (let i = 0; i < MAX_PLATES; i++) {
      const mesh = new THREE.Mesh(variants[i % variants.length], stack.material);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.visible = false; // the loop below decides, from how present it is
      stack.group.add(mesh);
      stack.meshes.push(mesh);
    }
  }

  loaded = true;
  rebuild(true);
});

/**
 * Re-cut the sheets after a curl or thickness change. Sheets are handed out
 * from the variant pool by index, so neighbours never carry the same curl.
 */
function refreshPaper() {
  if (!loaded) return;
  for (const geometry of shapes.paper.variants) geometry.dispose();
  shapes.paper = paperShape(params.curl, params.thick);

  const [paperStack] = stacks;
  const variants = shapes.paper.variants;
  for (let i = 0; i < paperStack.meshes.length; i++) {
    paperStack.meshes[i].geometry = variants[i % variants.length];
  }
  markChanged();
}

/*
 * The change from one stack to the other. `morph` runs 0 to 1: sheets have the
 * first half, plates the second, so the sequence empties to nothing in the
 * middle and fills again — x to 0, then 0 to x.
 *
 * Objects arrive whole and leave whole. So the change is exactly a count of
 * them running down and back up, and the only thing there is to shape is how
 * that count travels — which is what `ease` is.
 *
 * It runs down the frame and back up it: sheets go from the top down, plates
 * arrive from the bottom up. Both stacks keep their lowest slots, so both halves
 * pivot on the same place — the floor of the sequence.
 */

/*
 * Easing as a cubic bezier, written the way Figma and CSS write it: the two
 * control points of a curve from (0,0) to (1,1), x for time and y for how far
 * through the change it has got. Those four numbers are the whole vocabulary,
 * and they paste straight in and out of a design file.
 *
 * x is clamped to 0..1 because outside it the curve doubles back on itself and
 * time runs backwards. y is left alone, which is what lets a curve overshoot
 * its end and come back — the count runs past full and settles.
 */
const EASE_DEFAULT = "0.86, 0, 0.18, 1";
const bez = { ax: 0, bx: 0, cx: 0, ay: 0, by: 0, cy: 0 };
let easePoints = [0.86, 0, 0.18, 1];

function parseEase(text) {
  const parts = String(text)
    .replace(/cubic-bezier|[()]/g, "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
  return [
    THREE.MathUtils.clamp(parts[0], 0, 1),
    parts[1],
    THREE.MathUtils.clamp(parts[2], 0, 1),
    parts[3],
  ];
}

function setEase(points) {
  easePoints = points;
  const [x1, y1, x2, y2] = points;
  bez.cx = 3 * x1;
  bez.bx = 3 * (x2 - x1) - bez.cx;
  bez.ax = 1 - bez.cx - bez.bx;
  bez.cy = 3 * y1;
  bez.by = 3 * (y2 - y1) - bez.cy;
  bez.ay = 1 - bez.cy - bez.by;
}
setEase(easePoints);

const curveX = (t) => ((bez.ax * t + bez.bx) * t + bez.cx) * t;
const curveY = (t) => ((bez.ay * t + bez.by) * t + bez.cy) * t;
const slopeX = (t) => (3 * bez.ax * t + 2 * bez.bx) * t + bez.cx;

/*
 * The curve is parametric, so the x you have is not the t it is drawn by: the y
 * has to be found by solving for t first. Newton gets there in two or three
 * steps wherever the curve is steep, and a deep ease is flat at both ends where
 * the derivative says nothing useful — so a bisection finishes those.
 */
function eased(u) {
  if (u <= 0) return 0;
  if (u >= 1) return 1;

  let t = u;
  for (let i = 0; i < 8; i++) {
    const x = curveX(t) - u;
    if (Math.abs(x) < 1e-6) return curveY(t);
    const d = slopeX(t);
    if (Math.abs(d) < 1e-6) break;
    t = THREE.MathUtils.clamp(t - x / d, 0, 1);
  }

  let lo = 0;
  let hi = 1;
  t = u;
  for (let i = 0; i < 24; i++) {
    const x = curveX(t);
    if (Math.abs(x - u) < 1e-6) break;
    if (u > x) lo = t;
    else hi = t;
    t = (lo + hi) / 2;
  }
  return curveY(t);
}

/* How many of each stack stand in the sequence, kept for the frame: the loop
   sets what is visible from it, and picking has to agree with what it sees. */
const standing = { paper: 0, plate: 0 };

/*
 * The curve is read once, over the whole run, and the two halves are cut out of
 * what it gives. Easing each half separately instead would run the curve twice:
 * a deep ease would slow to a stop at the empty middle and start again, and
 * what is meant to be one motion would read as two.
 */
function measureStacks() {
  const t = eased(params.morph);
  standing.paper = params.count * (1 - THREE.MathUtils.clamp(t * 2, 0, 1));
  standing.plate = params.count * THREE.MathUtils.clamp(t * 2 - 1, 0, 1);
}

/*
 * How far the object ranked `r` has arrived, 0 to 1. The count is fractional,
 * so its fraction is exactly the object on the boundary and how far through its
 * own turn it is — one object is mid-arrival at any moment, and which one falls
 * out of the count rather than needing a schedule of its own.
 *
 * `grow` is how much of that shows as size: at 0 an object is simply there or
 * not, at 1 it comes the whole way up from nothing.
 */
function arrival(r, name) {
  const p = THREE.MathUtils.clamp(r + 1 - params.count + standing[name], 0, 1);
  return p * p * (3 - 2 * p); // smoothstep, so it does not start and stop hard
}

/*
 * Which slot counts as high, measured on screen rather than in the world. Top
 * is where the eye finds it, so the order has to follow the camera: orbit
 * underneath the sequence and what was the top of it is now the bottom, and the
 * change has to run the other way to still read as running downwards.
 *
 * Measured at the slot, not at the object standing in it. Displacement is a
 * separate gesture and must not reorder the change: pull one sheet out of the
 * middle of the stack and it is still the middle of the stack that it leaves
 * from, rather than jumping the queue for being the highest thing on screen.
 */
const order = [];
const rank = new Int32Array(MAX_PLATES);
const screenY = new Float32Array(MAX_PLATES);
const project = new THREE.Vector3();

function rankByHeight() {
  const n = params.count;
  for (let i = 0; i < n; i++) {
    project.copy(restPos[i]).project(camera);
    screenY[i] = project.y; // normalised device coordinates: +1 is the top
  }
  order.length = n;
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => screenY[b] - screenY[a]);
  for (let r = 0; r < n; r++) rank[order[r]] = r; // 0 is the topmost
}

let fitted = 1; // camera distance that frames the current layout at zoom 1
const lightCenter = new THREE.Vector3();
let lightRadius = 1;

/** Push the light panel values into the rig, for whichever renderer is up. */
function updateLighting() {
  applyLighting(lights, scene, renderer, params, mode === "tracing" ? "traced" : "live");
  fitLights(lights, lightCenter, lightRadius, params);
  pathTracer.bounces = Math.round(params.bounces);
}

function rebuild(frameCamera = false) {
  computeLayout(params, sequence.diameter, restPos, restQuat);
  for (let i = 0; i < params.count; i++) livePos[i].copy(restPos[i]);
  // plates dropped by a lower count must not come back still displaced
  for (let i = params.count; i < MAX_PLATES; i++) {
    lift[i] = 0;
    liftVel[i] = 0;
    offset[i] = 0;
  }
  // slots past the end go now; the ones in front of it are the loop's to show,
  // which is where how present they are gets a say
  for (const stack of stacks) {
    for (let i = params.count; i < stack.meshes.length; i++) stack.meshes[i].visible = false;
  }

  const { center, radius, axis, side } = layoutBounds(restPos, params.count, sequence.extent);
  lightCenter.copy(center);
  lightRadius = radius;
  updateLighting();

  // keep whatever angle the user has orbited to, but re-fit the distance
  const dir = new THREE.Vector3().subVectors(camera.position, controls.target);
  if (frameCamera || dir.lengthSq() < 1e-6) {
    if (view.az !== null) {
      dir.setFromSphericalCoords(1, view.pol, view.az);
    } else {
      dir.copy(defaultView(restQuat, params.count, axis, side));
    }
  }
  dir.normalize();

  fitted = fitDistance(dir, center);
  controls.minDistance = fitted * 0.22;
  controls.maxDistance = fitted * 2.6;

  controls.target.copy(center).add(panOffset);
  camera.position
    .copy(controls.target)
    .addScaledVector(
      dir,
      THREE.MathUtils.clamp(fitted * view.zoom, controls.minDistance, controls.maxDistance)
    );
  controls.update();
  markChanged();
}

const fitRight = new THREE.Vector3();
const fitUp = new THREE.Vector3();
const fitRel = new THREE.Vector3();

/**
 * Smallest camera distance along `dir` that keeps every plate inside the
 * frame. Depth along the view axis is linear in the distance, so each plate
 * gives a closed-form lower bound and the answer is the largest of them —
 * no iteration, and it holds for a row seen end-on as well as a flat ring.
 */
function fitDistance(dir, center) {
  // the frame is wider than it is tall, so let the sequence run right to the
  // edges horizontally while keeping headroom for a displaced plate
  const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * 1.02;
  const tanH = tanV * camera.aspect * 1.06;

  fitRight.crossVectors(UP, dir).normalize();
  if (fitRight.lengthSq() < 1e-6) fitRight.set(1, 0, 0);
  fitUp.crossVectors(dir, fitRight).normalize();

  const extent = sequence.extent;
  const r = extent * 1.8;
  let distance = extent * 4;

  for (let i = 0; i < params.count; i++) {
    fitRel.subVectors(restPos[i], center);
    const depthOffset = -fitRel.dot(dir);
    const x = Math.abs(fitRel.dot(fitRight)) + r;
    const y = Math.abs(fitRel.dot(fitUp)) + r;
    distance = Math.max(distance, x / tanH - depthOffset, y / tanV - depthOffset);
  }
  return distance;
}

// ------------------------------------------------------------- interaction --

const pointer = new THREE.Vector2();
let pointerInside = false;
const raycaster = new THREE.Raycaster();
const dragRel = new THREE.Vector3();

/* Drag state: which plate is held, and how far it has been pulled from rest. */
let dragIndex = -1;
let dragAmount = 0;
let dragGrab = 0;

/** Anything that invalidates the converged image comes through here. */
function markChanged(geometry = true) {
  if (exporting) return;
  if (geometry) {
    geoDirty = true;
    buildToken++;
  }
  camDirty = true;
  idleSince = 0;
  if (mode === "tracing") {
    mode = "live";
    updateLighting();
  }
}

function setPointer(e) {
  const rect = canvas.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  pointerInside = true;
}

/**
 * Where the cursor sits along world-up, measured on the vertical line through
 * a plate's rest position: the closest approach between that line and the
 * cursor ray. Tracking the ray rather than scaling a pixel delta keeps the
 * plate under the grab point at any camera angle or zoom.
 */
function dragOffset(index) {
  raycaster.setFromCamera(pointer, camera);
  const origin = raycaster.ray.origin;
  const dir = raycaster.ray.direction;

  const w0 = dragRel.subVectors(restPos[index], origin);
  const b = UP.dot(dir);
  const denom = 1 - b * b;
  if (denom < 1e-5) return dragAmount + dragGrab; // sighting straight down the axis

  const d = UP.dot(w0);
  const e = dir.dot(w0);
  return (b * e - d) / denom;
}

canvas.addEventListener("pointerdown", (e) => {
  // shift is the camera: let OrbitControls take the drag and pan with it
  if (e.button !== 0 || exporting || e.shiftKey) return;
  setPointer(e);
  const index = pickPlate();
  markChanged();
  if (index < 0) return; // empty space: let OrbitControls take the drag

  dragIndex = index;
  dragAmount = 0;
  dragGrab = dragOffset(index);
  controls.enabled = false;
  canvas.setPointerCapture(e.pointerId);
  canvas.style.cursor = "grabbing";
});

canvas.addEventListener("pointermove", (e) => {
  setPointer(e);
  if (dragIndex < 0) return;
  dragAmount = THREE.MathUtils.clamp(
    dragOffset(dragIndex) - dragGrab,
    -sequence.extent * 8,
    sequence.extent * 12
  );
  markChanged();
});

function endDrag(e) {
  if (dragIndex < 0) return;
  // commit the wave, so releasing leaves the plates where they were pulled
  for (let i = 0; i < params.count; i++) {
    offset[i] += brushWeight(Math.abs(i - dragIndex)) * dragAmount;
  }
  dragIndex = -1;
  dragAmount = 0;
  controls.enabled = true;
  canvas.style.cursor = "";
  markChanged();
  if (e && e.pointerId !== undefined && canvas.hasPointerCapture(e.pointerId)) {
    canvas.releasePointerCapture(e.pointerId);
  }
}

canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);
canvas.addEventListener("pointerleave", () => {
  pointerInside = false;
});

/* Plain wheel zooms, which OrbitControls handles; with shift held it resizes
   the brush, the one control with no handle in the scene. */
canvas.addEventListener(
  "wheel",
  (e) => {
    if (!e.shiftKey) return;
    e.preventDefault();
    e.stopPropagation();
    const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    params.brush = THREE.MathUtils.clamp(params.brush - step * 0.012, BRUSH_MIN, BRUSH_MAX);
    syncSliders();
    updateBrushHud();
    writeHash();
  },
  { passive: false, capture: true }
);

const pickCenter = new THREE.Vector3();
const pickEdgeX = new THREE.Vector3();
const pickEdgeZ = new THREE.Vector3();
const PLATE_X = new THREE.Vector3(1, 0, 0);
const PLATE_Z = new THREE.Vector3(0, 0, 1);

/**
 * A plate projects to an ellipse on screen. Projecting its centre plus two
 * radius vectors gives that ellipse's conjugate semi-axes, and the cursor is
 * over the plate when its offset, expressed in that basis, lands inside the
 * unit circle. Exact for any camera angle — a plane-intersection test goes to
 * pieces once the plates are seen close to edge-on — and when several plates
 * overlap, the nearest to the camera is the one you are looking at.
 */
function pickPlate() {
  if (!loaded || !pointerInside) return -1;

  const shape = activeShape();
  let best = -1;
  let bestDepth = Infinity;

  for (let i = 0; i < params.count; i++) {
    // an empty slot is not something to grab
    if (arrival(rank[i], "paper") <= 0 && arrival(rank[i], "plate") <= 0) continue;

    pickCenter.copy(livePos[i]).project(camera);
    if (pickCenter.z > 1) continue; // behind the camera

    pickEdgeX
      .copy(PLATE_X)
      .applyQuaternion(restQuat[i])
      .multiplyScalar(shape.radiusX)
      .add(livePos[i])
      .project(camera);
    pickEdgeZ
      .copy(PLATE_Z)
      .applyQuaternion(restQuat[i])
      .multiplyScalar(shape.radiusZ)
      .add(livePos[i])
      .project(camera);

    const ux = pickEdgeX.x - pickCenter.x;
    const uy = pickEdgeX.y - pickCenter.y;
    const vx = pickEdgeZ.x - pickCenter.x;
    const vy = pickEdgeZ.y - pickCenter.y;

    const det = ux * vy - uy * vx;
    if (Math.abs(det) < 1e-9) continue; // plate exactly edge-on

    const dx = pointer.x - pickCenter.x;
    const dy = pointer.y - pickCenter.y;
    const alpha = (dx * vy - dy * vx) / det;
    const beta = (ux * dy - uy * dx) / det;
    // a disc projects to an ellipse, a sheet to a parallelogram — same basis,
    // different test
    const inside = shape.round
      ? alpha * alpha + beta * beta <= 1
      : Math.abs(alpha) <= 1 && Math.abs(beta) <= 1;
    if (!inside) continue;

    if (pickCenter.z < bestDepth) {
      bestDepth = pickCenter.z;
      best = i;
    }
  }
  return best;
}

/** Raised cosine bell over sequence index — the brush profile. */
function brushWeight(distance) {
  if (params.brush < 0.5) return distance === 0 ? 1 : 0;
  const d = distance / params.brush;
  if (d >= 1) return 0;
  return 0.5 * (1 + Math.cos(Math.PI * d));
}

// --------------------------------------------------------------------- hud --

const brushValue = document.getElementById("brushValue");
const brushFill = document.getElementById("brushFill");
const statusEl = document.getElementById("status");

function updateBrushHud() {
  const affected = Math.min(params.count, 2 * Math.floor(Math.max(params.brush, 0.5)) + 1);
  brushValue.textContent = affected;
  brushFill.style.width = `${(params.brush / BRUSH_MAX) * 100}%`;
}

function setStatus(text) {
  if (statusEl.textContent !== text) statusEl.textContent = text;
}

const panel = document.getElementById("panel");
document.getElementById("panelToggle").addEventListener("click", () => {
  const collapsed = panel.dataset.collapsed === "true";
  panel.dataset.collapsed = String(!collapsed);
});

/*
 * The panel folds, a group at a time. Which groups are open is about the desk
 * rather than the scene, so it stays out of the settings string — a link you
 * send someone should carry the arrangement, not how you had your controls.
 */
const FOLD_KEY = "plate-flow:folds";
const FOLD_OPEN = ["object", "sequence", "change"];

let foldState = {};
try {
  foldState = JSON.parse(localStorage.getItem(FOLD_KEY) || "{}");
} catch {
  foldState = {};
}

for (const fold of document.querySelectorAll(".fold")) {
  const name = fold.dataset.fold;
  const head = fold.querySelector(".fold-head");
  const set = (open) => {
    fold.dataset.open = String(open);
    head.setAttribute("aria-expanded", String(open));
  };
  set(name in foldState ? foldState[name] : FOLD_OPEN.includes(name));
  head.addEventListener("click", () => {
    const open = fold.dataset.open !== "true";
    set(open);
    foldState[name] = open;
    try {
      localStorage.setItem(FOLD_KEY, JSON.stringify(foldState));
    } catch {
      // private browsing, or storage full: the folds just are not remembered
    }
  });
}

/*
 * Controls that do nothing in the current state. Left live they read as broken
 * — line width with the lines off, samples on a vector export — and the honest
 * answer is not to hide them, which makes the panel jump around underneath the
 * cursor, but to show they are not in play.
 */
const gated = Array.from(document.querySelectorAll("[data-needs]"));
const available = {};

function refreshAvailable() {
  const next = {
    // sheets are what curl, so it says nothing about a sequence of plates
    paper: params.morph < 1,
    // the traced pass still runs for an export even with idle tracing off
    traced: params.trace >= 0.5 || params.engine < 0.5,
    lines: Math.round(params.lines) !== 0,
    pixels: Math.round(params.format) === 0,
    samples: Math.round(params.format) === 0 && params.engine < 0.5,
  };

  let changed = false;
  for (const key of Object.keys(next)) {
    if (available[key] !== next[key]) changed = true;
    available[key] = next[key];
  }
  if (!changed) return; // it runs every frame; the DOM should not

  for (const el of gated) el.dataset.off = String(!available[el.dataset.needs]);
}

/*
 * Every setting — layout, lighting, colours, camera — round-trips through one
 * string. It goes in the URL hash, in localStorage so a bare reload comes back
 * as you left it, and in a field in the panel you can copy out and paste back.
 */
const NUMERIC_KEYS = [
  "morph",
  "seconds",
  "grow",
  "curl",
  "twist",
  "count",
  "spread",
  "curve",
  "rise",
  "tilt",
  "thick",
  "brush",
  "bounce",
  "key",
  "angle",
  "height",
  "softness",
  "warmth",
  "ambient",
  "exposure",
  "bounces",
  "denoise",
  "roughness",
  "detail",
  "aspect",
  "width",
  "over",
  "shots",
  "alpha",
  "engine",
  "format",
  "lines",
  "lineWidth",
  "edges",
  "creases",
  "minLine",
  "trace",
];
const STORE_KEY = "plate-flow:settings";

function serialize() {
  const out = new URLSearchParams();
  for (const key of NUMERIC_KEYS) out.set(key, String(params[key]));
  out.set("color", params.color.replace("#", ""));
  out.set("bg", params.bg.replace("#", ""));
  out.set("ink", params.ink.replace("#", ""));
  out.set("ease", params.ease);
  // `offset` here is the module-level displacement array; the camera vector
  // needs its own name
  const viewOffset = new THREE.Vector3().subVectors(camera.position, controls.target);
  const spherical = new THREE.Spherical().setFromVector3(viewOffset);
  out.set("az", spherical.theta.toFixed(3));
  out.set("pol", spherical.phi.toFixed(3));
  out.set("zoom", view.zoom.toFixed(3));
  out.set("pan", `${panOffset.x.toFixed(3)},${panOffset.y.toFixed(3)},${panOffset.z.toFixed(3)}`);
  return out.toString();
}

/** Accepts a bare settings string or a whole URL with one on the end. */
function deserialize(raw) {
  const text = raw.includes("#") ? raw.slice(raw.indexOf("#") + 1) : raw.trim();
  if (!text) return false;

  const values = new URLSearchParams(text);
  for (const key of NUMERIC_KEYS) {
    const value = parseFloat(values.get(key));
    if (Number.isFinite(value)) params[key] = value;
  }

  // settings saved before the change existed named an object rather than a
  // point between two, so read the old key as one end or the other
  if (!values.has("morph")) {
    const legacy = parseFloat(values.get("shape"));
    if (Number.isFinite(legacy)) params.morph = legacy >= 0.5 ? 0 : 1;
  }
  for (const key of ["color", "bg", "ink"]) {
    const value = values.get(key);
    if (value) params[key] = value.startsWith("#") ? value : `#${value}`;
  }

  const curve = parseEase(values.get("ease"));
  if (curve) {
    params.ease = values.get("ease");
    setEase(curve);
  }

  const az = parseFloat(values.get("az"));
  const pol = parseFloat(values.get("pol"));
  if (Number.isFinite(az) && Number.isFinite(pol)) {
    view.az = az;
    view.pol = pol;
  }
  const zoom = parseFloat(values.get("zoom"));
  if (Number.isFinite(zoom)) view.zoom = THREE.MathUtils.clamp(zoom, 0.2, 3);
  const pan = (values.get("pan") || "").split(",").map(Number);
  if (pan.length === 3 && pan.every(Number.isFinite)) panOffset.set(pan[0], pan[1], pan[2]);
  return true;
}

function readSettings() {
  let source = window.location.hash.slice(1);
  if (!source) {
    try {
      source = localStorage.getItem(STORE_KEY) || "";
    } catch {
      source = "";
    }
  }
  if (source) deserialize(source);
}

let writeTimer = 0;
function writeHash() {
  clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    const text = serialize();
    window.history.replaceState(null, "", `#${text}`);
    try {
      localStorage.setItem(STORE_KEY, text);
    } catch {
      // private browsing, or storage full — the hash still carries it
    }
    // do not fight the user for the field they may be pasting into
    if (document.activeElement !== settingsField) settingsField.value = text;
  }, 250);
}

const syncers = [];
function syncSliders() {
  for (const sync of syncers) sync();
}

function bindSlider(id, key, format, onChange) {
  const input = document.getElementById(id);
  const out = document.getElementById(`${id}Out`);
  const sync = () => {
    input.value = params[key];
    out.textContent = format(params[key]);
  };
  sync();
  syncers.push(sync);
  input.addEventListener("input", () => {
    params[key] = parseFloat(input.value);
    out.textContent = format(params[key]);
    onChange();
    updateBrushHud();
    writeHash();
  });
  return sync; // for the few that something other than the user also moves
}

function bindColor(id, key, apply) {
  const input = document.getElementById(id);
  const out = document.getElementById(`${id}Out`);
  const sync = () => {
    input.value = params[key];
    out.textContent = params[key];
    apply(params[key]);
  };
  sync();
  syncers.push(sync);
  input.addEventListener("input", () => {
    params[key] = input.value;
    out.textContent = input.value;
    apply(input.value);
    markChanged(false);
    writeHash();
  });
}

const themeColor = new THREE.Color();

/** Flip the interface to light-on-dark when the backdrop gets dark. */
function applyTheme(value) {
  themeColor.set(value);
  const luminance = 0.2126 * themeColor.r + 0.7152 * themeColor.g + 0.0722 * themeColor.b;
  document.body.dataset.theme = luminance < 0.16 ? "dark" : "light";
  // the curve is drawn in the ink colour, which the theme has just changed
  drawEaseCurve();
}

const settingsField = document.getElementById("settings");
const f2 = (v) => v.toFixed(2);

readSettings();

// form
bindSlider(
  "count",
  "count",
  (v) => String(v),
  () => rebuild()
);
bindSlider("spread", "spread", f2, () => rebuild());
bindSlider("curve", "curve", f2, () => rebuild());
bindSlider("rise", "rise", f2, () => rebuild());
bindSlider(
  "tilt",
  "tilt",
  (v) => `${v}°`,
  () => rebuild()
);
// sheets carry their thickness in the geometry, plates in the scale
bindSlider("thick", "thick", f2, () => refreshPaper());
// motion
bindSlider(
  "brush",
  "brush",
  (v) => v.toFixed(1),
  () => markChanged()
);
bindSlider("bounce", "bounce", f2, () => markChanged());
// light
const relight = () => {
  updateLighting();
  markChanged(false);
};
bindSlider("key", "key", f2, relight);
bindSlider("angle", "angle", (v) => `${v}°`, relight);
bindSlider("height", "height", (v) => `${v}°`, relight);
bindSlider("softness", "softness", f2, relight);
bindSlider("warmth", "warmth", f2, relight);
bindSlider("ambient", "ambient", f2, relight);
bindSlider("exposure", "exposure", f2, relight);
// render
bindSlider("bounces", "bounces", (v) => String(Math.round(v)), relight);
bindSlider("denoise", "denoise", f2, () => markChanged(false));
// surface
bindSlider("roughness", "roughness", f2, () => {
  for (const m of materials.all) m.roughness = params.roughness;
  markChanged(false);
});
bindSlider(
  "width",
  "width",
  (v) => String(Math.round(v)),
  () => {}
);
bindSlider(
  "over",
  "over",
  (v) => `${Math.round(v)}x`,
  () => {}
);

/*
 * The change between the two stacks, and the slider that scrubs it. The select
 * is a shortcut to one end or the other: there is one piece of state here, not
 * a mode and a position within it, so a scrub and a jump cannot disagree.
 */
const syncMorph = bindSlider(
  "morph",
  "morph",
  (v) => (v <= 0 ? "paper" : v >= 1 ? "plates" : `${Math.round(v * 100)}%`),
  () => {
    setPlaying(0);
    markChanged();
    syncShape();
  }
);
bindSlider(
  "seconds",
  "seconds",
  (v) => `${v.toFixed(1)}s`,
  () => {}
);
/*
 * The easing field, and a drawing of what is in it. The curve is the one thing
 * here you cannot read off four numbers at a glance, and a typo in them is
 * silent otherwise — it just makes the change feel wrong.
 */
const easeField = document.getElementById("ease");
const easeCurve = document.getElementById("easeCurve");
const easeCtx = easeCurve.getContext("2d");

function drawEaseCurve() {
  const w = easeCurve.width;
  const h = easeCurve.height;
  const pad = 10;
  const ink = getComputedStyle(easeCurve).color;
  const [x1, y1, x2, y2] = easePoints;

  /* A curve is free to leave 0..1 on the way — that is the point of letting the
     control points overshoot — so the drawing fits whatever range it covers
     rather than assuming the unit square, and the square is drawn inside it.
     The handles are fitted too: one sitting off the top of the frame is worse
     than a curve with some room above it. */
  let low = Math.min(0, y1, y2);
  let high = Math.max(1, y1, y2);
  for (let i = 0; i <= 32; i++) {
    const y = curveY(i / 32);
    low = Math.min(low, y);
    high = Math.max(high, y);
  }
  const px = (x) => pad + x * (w - pad * 2);
  const py = (y) => h - pad - ((y - low) / (high - low)) * (h - pad * 2);

  easeCtx.clearRect(0, 0, w, h);
  easeCtx.globalAlpha = 0.22;
  easeCtx.strokeStyle = ink;
  easeCtx.lineWidth = 2;
  easeCtx.strokeRect(px(0), py(1), px(1) - px(0), py(0) - py(1));

  // the handles, as a design tool draws them
  easeCtx.globalAlpha = 0.4;
  easeCtx.beginPath();
  easeCtx.moveTo(px(0), py(0));
  easeCtx.lineTo(px(x1), py(y1));
  easeCtx.moveTo(px(1), py(1));
  easeCtx.lineTo(px(x2), py(y2));
  easeCtx.stroke();
  for (const [x, y] of [
    [x1, y1],
    [x2, y2],
  ]) {
    easeCtx.beginPath();
    easeCtx.arc(px(x), py(y), 4, 0, Math.PI * 2);
    easeCtx.fillStyle = ink;
    easeCtx.fill();
  }

  easeCtx.globalAlpha = 1;
  easeCtx.lineWidth = 3;
  easeCtx.beginPath();
  for (let i = 0; i <= 64; i++) {
    const t = i / 64;
    const x = px(curveX(t));
    const y = py(curveY(t));
    if (i === 0) easeCtx.moveTo(x, y);
    else easeCtx.lineTo(x, y);
  }
  easeCtx.stroke();
}

function applyEase(text, live) {
  const points = parseEase(text);
  easeField.dataset.bad = points ? "false" : "true";
  if (!points) return;
  params.ease = text.trim();
  setEase(points);
  drawEaseCurve();
  if (live) {
    markChanged();
    writeHash();
  }
}

const syncEase = () => {
  easeField.value = params.ease;
  applyEase(params.ease, false);
};
syncEase();
syncers.push(syncEase);
easeField.addEventListener("input", () => applyEase(easeField.value, true));
easeField.addEventListener("focus", () => easeField.select());
// a field left holding something unparseable goes back to what is in use
easeField.addEventListener("blur", () => {
  if (easeField.dataset.bad === "true") syncEase();
});

bindSlider(
  "grow",
  "grow",
  (v) => (v <= 0 ? "pop" : v.toFixed(2)),
  () => markChanged()
);

const shapeSelect = document.getElementById("shape");
const syncShape = () => {
  shapeSelect.value = params.morph >= 0.5 ? "1" : "0";
};
syncShape();
syncers.push(syncShape);
shapeSelect.addEventListener("change", () => {
  params.morph = parseFloat(shapeSelect.value);
  setPlaying(0);
  syncMorph();
  markChanged();
  writeHash();
});

/* Playing it is a direction rather than a flag, so the button runs it back the
   other way once it has arrived — there is nowhere else for it to go. */
let playing = 0;
const playButton = document.getElementById("play");

function setPlaying(direction) {
  playing = direction;
  playButton.textContent = direction ? "stop" : "play";
}

playButton.addEventListener("click", () => {
  if (playing) {
    setPlaying(0);
    writeHash();
    return;
  }
  setPlaying(params.morph >= 0.999 ? -1 : 1);
});

// regenerating six sheets is a few milliseconds, so it can ride the slider
bindSlider("curl", "curl", f2, () => refreshPaper());
bindSlider(
  "twist",
  "twist",
  (v) => `${Math.round(v)}°`,
  () => rebuild()
);

const linesSelect = document.getElementById("lines");
const syncLines = () => {
  linesSelect.value = String(Math.round(params.lines));
};
syncLines();
syncers.push(syncLines);
linesSelect.addEventListener("change", () => {
  params.lines = parseFloat(linesSelect.value);
  markChanged(false);
  writeHash();
});
bindSlider("lineWidth", "lineWidth", f2, () => markChanged(false));
bindSlider("edges", "edges", f2, () => markChanged(false));
bindSlider("creases", "creases", f2, () => markChanged(false));
bindSlider(
  "minLine",
  "minLine",
  (v) => `${Math.round(v)}px`,
  () => markChanged(false)
);

const formatSelect = document.getElementById("format");
const syncFormat = () => {
  formatSelect.value = String(Math.round(params.format));
};
syncFormat();
syncers.push(syncFormat);
formatSelect.addEventListener("change", () => {
  params.format = parseFloat(formatSelect.value);
  writeHash();
});

const engineSelect = document.getElementById("engine");
const syncEngine = () => {
  engineSelect.value = params.engine >= 0.5 ? "1" : "0";
};
syncEngine();
syncers.push(syncEngine);
engineSelect.addEventListener("change", () => {
  params.engine = parseFloat(engineSelect.value);
  writeHash();
});

const aspectSelect = document.getElementById("aspect");
const syncAspect = () => {
  const match = Array.from(aspectSelect.options).find(
    (option) => Math.abs(parseFloat(option.value) - params.aspect) < 0.01
  );
  aspectSelect.value = match ? match.value : "0";
};
syncAspect();
syncers.push(syncAspect);
aspectSelect.addEventListener("change", () => {
  params.aspect = parseFloat(aspectSelect.value);
  onResize();
  writeHash();
});
const alphaToggle = document.getElementById("alpha");
const syncAlpha = () => {
  alphaToggle.checked = params.alpha >= 0.5;
};
syncAlpha();
syncers.push(syncAlpha);
alphaToggle.addEventListener("change", () => {
  params.alpha = alphaToggle.checked ? 1 : 0;
  writeHash();
});
bindSlider(
  "shots",
  "shots",
  (v) => String(Math.round(v)),
  () => {}
);
bindSlider("detail", "detail", f2, () => {
  materials.setDetail(params.detail);
  markChanged(false);
});
// the materials were built before the saved settings were read
for (const m of materials.all) m.roughness = params.roughness;
materials.setDetail(params.detail);
bindColor("color", "color", (value) => {
  for (const m of materials.all) m.color.set(value);
});
bindColor("ink", "ink", () => {}); // read at draw time; bindColor marks the change
bindColor("bg", "bg", (value) => {
  setBackdropColor(backdrop, value);
  applyTheme(value);
  // the surround, visible whenever the frame is letterboxed, is the backdrop
  // stepped down so the edge of the frame stays legible
  document.body.style.backgroundColor = `#${themeColor
    .set(value)
    .multiplyScalar(0.78)
    .getHexString()}`;
});

/** Take a pasted settings string and put the whole scene back where it was. */
function applySettings(raw) {
  if (!deserialize(raw)) return;
  for (const m of materials.all) m.roughness = params.roughness;
  materials.setDetail(params.detail);
  setPlaying(0);
  syncSliders();
  refreshPaper();
  onResize();
  updateBrushHud();
  rebuild(true);
  writeHash();
}

settingsField.value = serialize();
settingsField.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    applySettings(settingsField.value);
    settingsField.blur();
  }
});
settingsField.addEventListener("change", () => applySettings(settingsField.value));
settingsField.addEventListener("focus", () => settingsField.select());

document.getElementById("copySettings").addEventListener("click", async (e) => {
  const button = e.currentTarget;
  const text = `${window.location.origin}${window.location.pathname}#${serialize()}`;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = "copied";
  } catch {
    // clipboard blocked (insecure origin, or denied) — fall back to selecting
    settingsField.focus();
    settingsField.select();
    button.textContent = "select + copy";
  }
  setTimeout(() => (button.textContent = "copy"), 1400);
});

const traceToggle = document.getElementById("trace");
const syncTrace = () => {
  traceToggle.checked = params.trace >= 0.5;
};
syncTrace();
syncers.push(syncTrace);
traceToggle.addEventListener("change", () => {
  params.trace = traceToggle.checked ? 1 : 0;
  markChanged();
  if (!traceToggle.checked) setStatus("live");
  writeHash();
});

updateBrushHud();

controls.addEventListener("change", () => {
  // track the user's zoom as a multiple of the framing distance, so changing
  // the arrangement refits without throwing away how far in they had come
  view.zoom = THREE.MathUtils.clamp(camera.position.distanceTo(controls.target) / fitted, 0.2, 3);
  panOffset.copy(controls.target).sub(lightCenter);
});
controls.addEventListener("start", () => markChanged(false));
controls.addEventListener("end", writeHash);

// ------------------------------------------------------------------ export --

/*
 * Saving a frame is not just a screenshot: it is the one moment nothing has to
 * stay interactive, so it can afford what the live view cannot. The buffer is
 * rendered at a multiple of the window and the sample budget is spent in full,
 * then the browser scales the result down on save — and downsampling is itself
 * a strong noise reducer, since it averages several independent estimates into
 * every output pixel.
 */
let exportCancel = false;
let exportSamples = 0;
let exportRestore = null;
let exportLabel = "";
let exportOutput = null;
let exportPhase = "idle";
let exportOversample = 1;

const exportButton = document.getElementById("exportImage");

document.getElementById("resetOffsets").addEventListener("click", () => {
  // only the displacements: the camera stays exactly where it was framed
  offset.fill(0);
  markChanged();
});

/**
 * Two engines. The path tracer is the one that resolves bounced light, and it
 * costs seconds to minutes; the rasteriser is the live view, and it costs a
 * frame. Which one an export uses is its own choice, not a side effect of what
 * the live view happens to be doing.
 */
async function beginExport() {
  const frame = viewportSize();
  const ratio = params.aspect > 0 ? params.aspect : frame.width / frame.height;
  const outW = Math.round(params.width);
  const outH = Math.max(1, Math.round(outW / ratio));

  // Clamp before allocating: the tracer holds several float targets at this
  // size, and asking for more than the driver's texture limit fails quietly
  // rather than loudly.
  const limit = renderer.capabilities.maxTextureSize;
  let over = Math.max(1, Math.round(params.over));
  while (
    over > 1 &&
    (outW * over > limit || outH * over > limit || outW * outH * over * over > 33e6)
  ) {
    over -= 1;
  }

  const w = outW * over;
  const h = outH * over;
  exportOutput = { width: outW, height: outH };
  exportOversample = over;

  exportRestore = {
    pixelRatio: renderer.getPixelRatio(),
    renderScale: pathTracer.renderScale,
  };
  exporting = true;
  exportPhase = "setup";
  exportCancel = false;
  exportSamples = Math.max(1, Math.round(params.shots));

  controls.enabled = false;
  renderer.setPixelRatio(1);
  renderer.setSize(w, h, false);
  composer.setSize(w, h);
  // the export buffer is already oversampled, so the line pass need not be
  linePass.setSize(w, h, 1);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  pathTracer.renderScale = 1;

  /*
   * Transparency is a background question, not an environment one. Dropping
   * `scene.background` leaves the subject lit exactly as it was — the
   * environment still lights it and still shows in its reflections — while
   * rays that hit nothing come back with no alpha instead of backdrop colour.
   */
  if (params.alpha >= 0.5) {
    scene.background = null;
    /* Bloom writes alpha across the whole frame — a transparent export came out
       with an eighth of an alpha everywhere the backdrop used to be. Glow has
       nowhere to land without a background behind it, so it comes off. The
       traced path is unaffected: its own quad overwrites the frame. */
    bloom.enabled = false;
  }

  exportButton.textContent = "cancel";
  const traced = params.engine < 0.5 && Math.round(params.lines) !== 1;
  exportLabel = `${outW}x${outH}${over > 1 ? ` @${over}x` : ""}${
    params.alpha >= 0.5 ? " alpha" : ""
  }`;

  if (traced) {
    mode = "tracing";
    updateLighting();
    setStatus(`preparing ${exportLabel}`);
    try {
      if (!tracerReady || geoDirty) {
        await pathTracer.setSceneAsync(scene, camera);
        tracerReady = true;
        geoDirty = false;
      } else {
        pathTracer.updateMaterials();
        pathTracer.updateLights();
        pathTracer.updateEnvironment();
      }
      pathTracer.updateCamera();
    } catch (error) {
      console.error("Plate Flow: could not prepare the path traced export", error);
      finishExport(false);
      return;
    }
  } else {
    mode = "live";
    updateLighting();
    if (params.alpha >= 0.5) pathTracer.updateEnvironment();
  }

  if (exportCancel) {
    finishExport(false);
    return;
  }
  exportPhase = "render";
}

function finishExport(save) {
  if (save) {
    // Scaling the oversampled buffer down here is what turns extra pixels into
    // less noise: every output pixel becomes the mean of several independent
    // estimates. Saving the large buffer as-is would throw that away.
    const out = document.createElement("canvas");
    out.width = exportOutput.width;
    out.height = exportOutput.height;
    const ctx = out.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, 0, 0, out.width, out.height);

    const link = document.createElement("a");
    link.download = `plate-flow-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.png`;
    link.href = out.toDataURL("image/png");
    link.click();
  }

  exporting = false;
  exportPhase = "idle";
  exportOversample = 1;
  exportCancel = false;
  if (scene.background !== backdrop) {
    scene.background = backdrop;
    pathTracer.updateEnvironment();
  }
  renderer.setPixelRatio(exportRestore.pixelRatio);
  pathTracer.renderScale = exportRestore.renderScale;
  exportRestore = null;
  bloom.enabled = true;
  controls.enabled = true;
  exportButton.textContent = "render";
  onResize();
}

exportButton.addEventListener("click", () => {
  if (exporting) {
    exportCancel = true;
    return;
  }
  setPlaying(0); // a render is one moment, so stop moving through them
  if (Math.round(params.format) === 1) exportSVG();
  else beginExport();
});

function download(text, mime, extension) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const blob = new Blob([text], { type: mime });
  const link = document.createElement("a");
  link.download = `plate-flow-${stamp}${extension}`;
  link.href = URL.createObjectURL(blob);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/*
 * Vector export. The line pass already produces a one-pixel skeleton on its way
 * to a stroke, which is exactly what a tracer wants: walking that gives
 * centrelines, so the stroke width stays a property of the path and can be
 * changed afterwards. Tracing the drawn stroke instead — what an image tracer
 * would do — would return the outline of every line, two paths each, filled.
 *
 * None of the shading matters here, so there is nothing to accumulate and no
 * reason to consult the engine: it is one frame and a walk over the mask.
 */
function exportSVG() {
  const frame = viewportSize();
  const ratio = params.aspect > 0 ? params.aspect : frame.width / frame.height;
  const outW = Math.round(params.width);
  const outH = Math.max(1, Math.round(outW / ratio));

  // the trace only needs enough resolution to place the paths; the output is
  // resolution-independent once it is curves
  const traceW = Math.min(outW, 2200);
  const traceH = Math.max(1, Math.round(traceW / ratio));

  const restore = { pixelRatio: renderer.getPixelRatio() };
  exporting = true;
  exportPhase = "svg";
  controls.enabled = false;
  exportButton.textContent = "tracing";
  setStatus(`tracing ${outW}x${outH}`);

  renderer.setPixelRatio(1);
  renderer.setSize(traceW, traceH, false);
  camera.aspect = traceW / traceH;
  camera.updateProjectionMatrix();
  linePass.setSize(traceW, traceH, 1);

  // give the status a frame to paint before the walk blocks the main thread
  requestAnimationFrame(() => {
    try {
      const traced = params.minLine * (traceW / outW);
      const mask = linePass.readMask(renderer, scene, camera, {
        depth: params.edges,
        normal: params.creases,
        minLength: traced,
      });
      const paths = traceMask(mask.pixels, mask.width, mask.height, {
        minLength: traced,
      });
      const svg = buildSVG(paths, {
        width: outW,
        height: outH,
        scale: traceW / outW,
        stroke: params.ink,
        strokeWidth: +params.lineWidth.toFixed(2),
        background: params.alpha >= 0.5 ? null : params.bg,
      });
      download(svg, "image/svg+xml", ".svg");
      setStatus(`traced ${paths.length} paths`);
    } catch (error) {
      console.error("Plate Flow: could not trace the lines", error);
      setStatus("tracing failed");
    } finally {
      exporting = false;
      exportPhase = "idle";
      renderer.setPixelRatio(restore.pixelRatio);
      controls.enabled = true;
      exportButton.textContent = "render";
      onResize();
    }
  });
}

// -------------------------------------------------------------------- loop --

const clock = new THREE.Clock();

function settled() {
  if (dragIndex >= 0) return false;
  for (let i = 0; i < params.count; i++) {
    if (Math.abs(liftVel[i]) > 1e-3 || Math.abs(lift[i] - target[i]) > 1e-3) return false;
  }
  return true;
}

let building = false;
let tracerReady = false;

/**
 * Hand the current, now-static scene to the path tracer, then switch to it.
 *
 * The order matters: the BVH build is awaited, and until it lands the tracer
 * still holds whatever scene it was last given — an empty one, the first time.
 * Switching mode up front means those frames render that stale scene, which
 * looks exactly like the plates vanishing. So nothing changes over until the
 * handover has actually completed, and a build that gets superseded, or that
 * finishes after tracing was switched off, is dropped.
 */
async function startTracing() {
  if (building) return;

  const token = ++buildToken;
  building = true;
  try {
    if (geoDirty || !tracerReady) {
      if (await workerProbe) {
        await pathTracer.setSceneAsync(scene, camera);
      } else {
        pathTracer.setScene(scene, camera);
      }
      tracerReady = true;
    }
  } catch (error) {
    console.error("Plate Flow: path tracer setup failed", error);
    params.trace = 0;
    syncSliders();
    setStatus("live · path tracing unavailable");
    return;
  } finally {
    building = false;
  }

  if (token !== buildToken || params.trace < 0.5) return;

  mode = "tracing";
  updateLighting();
  // materials as well as lights: a colour or roughness change does not dirty
  // the geometry, so without this the traced pass keeps the old surface
  pathTracer.updateMaterials();
  pathTracer.updateLights();
  pathTracer.updateEnvironment();
  pathTracer.updateCamera();
  geoDirty = false;
  camDirty = false;
}

function animate() {
  const dt = Math.min(clock.getDelta(), 1 / 30);
  const time = clock.elapsedTime;
  const now = performance.now();

  if (playing) {
    params.morph = THREE.MathUtils.clamp(
      params.morph + (playing * dt) / Math.max(params.seconds, 0.1),
      0,
      1
    );
    if (params.morph <= 0 || params.morph >= 1) {
      setPlaying(0);
      writeHash();
    }
    syncMorph();
    syncShape();
    markChanged();
  }

  measureStacks();
  rankByHeight();
  refreshAvailable();
  hovered = dragIndex >= 0 ? dragIndex : pickPlate();
  if (dragIndex < 0) canvas.style.cursor = hovered >= 0 ? "grab" : "";

  // spring each plate towards the wave the dragged plate is driving
  const omega = 18;
  const zeta = THREE.MathUtils.lerp(1.0, 0.3, params.bounce);
  for (let i = 0; i < params.count; i++) {
    target[i] = offset[i] + (dragIndex < 0 ? 0 : brushWeight(Math.abs(i - dragIndex)) * dragAmount);
    const accel = omega * omega * (target[i] - lift[i]) - 2 * zeta * omega * liftVel[i];
    liftVel[i] += accel * dt;
    lift[i] += liftVel[i] * dt;
  }

  const cameraMoved = controls.update();
  if (cameraMoved) camDirty = true;
  if (!settled()) markChanged();

  // Transforms are only touched in live mode: the idle drift has to stop for
  // the tracer to have anything static to converge on.
  if (mode === "live") {
    for (let i = 0; i < params.count; i++) {
      // the drift is what keeps a marginal edge crossing the detector's
      // threshold, so lines get a still scene to be found in
      drift[i] = params.lines >= 0.5 ? 0 : Math.sin(time * 0.5 + i * 0.55) * 0.07;
      livePos[i].copy(restPos[i]).addScaledVector(UP, lift[i] + drift[i]);
    }

    for (let i = 0; i < params.count; i++) {
      const h = lift[i];
      // displaced plates lean and swell a hair, so a pull reads as a gesture
      tmpQuat.setFromAxisAngle(tiltAxis, h * 0.05 + drift[i] * 0.12);
      const s = 1 + h * 0.012;

      for (const stack of stacks) {
        const mesh = stack.meshes[i];
        if (!mesh) break;

        const p = arrival(rank[i], stack.name);
        mesh.visible = p > 0;
        if (!mesh.visible) continue;

        mesh.position.copy(livePos[i]);
        mesh.quaternion.copy(restQuat[i]).multiply(tmpQuat);
        // paper carries its thickness in the geometry, so scaling Y here would
        // only flatten its curl
        const g = s * (1 - params.grow * (1 - p));
        mesh.scale.set(g, stack.name === "paper" ? g : g * params.thick, g);
      }
    }
  }

  const busy = playing !== 0 || dragIndex >= 0 || cameraMoved || !settled();
  if (busy) {
    idleSince = 0;
  } else if (idleSince === 0) {
    idleSince = now;
  }

  if (exporting && exportPhase !== "render") {
    // handing the scene over, or tracing: keep something on screen meanwhile
    composer.render();
  } else if (exporting) {
    if (mode === "tracing" && tracerReady) {
      pathTracer.renderSample();
      const done = Math.round(pathTracer.samples);
      setStatus(`rendering ${exportLabel} · ${done}/${exportSamples} samples`);
      if (exportCancel) finishExport(false);
      else if (done >= exportSamples) {
        if (params.lines >= 0.5) drawLines();
        finishExport(true);
      }
    } else {
      composer.render();
      if (params.lines >= 0.5) drawLines();
      finishExport(!exportCancel);
    }
  } else if (mode === "tracing" && tracerReady) {
    pathTracer.renderSample();
    if (params.lines >= 0.5) drawLines();
    setStatus(`path traced · ${Math.round(pathTracer.samples)} samples`);
  } else {
    composer.render();
    if (params.lines >= 0.5) drawLines();
    if (building) {
      setStatus("preparing path trace");
    } else if (
      params.trace >= 0.5 &&
      Math.round(params.lines) !== 1 && // nothing to trace for: lines replace it
      loaded &&
      idleSince &&
      now - idleSince > IDLE_MS
    ) {
      startTracing();
    } else {
      setStatus(params.trace >= 0.5 ? "live" : "live · path tracing off");
    }
  }

  requestAnimationFrame(animate);
}
animate();

// ------------------------------------------------------------------ resize --

/** Largest box of the chosen aspect that fits the window, or the window. */
function viewportSize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (params.aspect <= 0) return { width: w, height: h };

  const ratio = params.aspect;
  let width = w;
  let height = Math.round(w / ratio);
  if (height > h) {
    height = h;
    width = Math.round(h * ratio);
  }
  return { width, height };
}

function onResize() {
  if (exporting) return; // the buffer is deliberately not the window size
  const { width, height } = viewportSize();
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
  composer.setSize(width, height);
  linePass.setSize(width, height, 2);
  pathTracer.updateCamera();
  markChanged(false);
}
window.addEventListener("resize", onResize);
onResize();
