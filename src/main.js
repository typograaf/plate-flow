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
import { buildPlateMaterial } from "./material.js";
import { computeLayout, layoutBounds, defaultView } from "./layout.js";
import { plateShape, paperShape } from "./shapes.js";
import { LinePass } from "./lines.js";
import { traceMask, buildSVG, strokePaths } from "./trace.js";

const MAX_PLATES = 96;
const UP = new THREE.Vector3(0, 1, 0);

const params = {
  shape: 0, // 0 plate, 1 paper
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
const lineLayer = document.getElementById("lineLayer");
const lineContext = lineLayer.getContext("2d");

/*
 * Lines are traced to paths and then drawn as strokes, rather than being drawn
 * on the GPU from the mask directly. Every attempt at the latter showed its
 * workings: ragged where the mask was ragged, and wedged wherever a
 * morphological step could not tell two nearby lines from one broken one. A
 * path has none of those problems — it is a curve with a width, and the canvas
 * draws it the same way it draws any other stroke.
 *
 * It costs a read back from the GPU and a walk over the mask, which is far too
 * slow for every frame. It does not need to be: with the drift paused there is
 * nothing to redraw until something actually moves, so this runs once the
 * scene settles, exactly like the path tracer.
 */
let tracedLines = null;
let linesDirty = true;

const TRACE_LIMIT = 1100; // longest side to trace at; paths scale up for free

function traceLines(width, height, minLength) {
  const longest = Math.max(width, height);
  const shrink = Math.min(1, TRACE_LIMIT / longest);
  const traceW = Math.max(2, Math.round(width * shrink));
  const traceH = Math.max(2, Math.round(height * shrink));

  linePass.setSize(traceW, traceH, 1);
  const mask = linePass.readMask(renderer, scene, camera, {
    depth: params.edges,
    normal: params.creases,
  });

  return {
    paths: traceMask(mask.pixels, mask.width, mask.height, { minLength: minLength * shrink }),
    width: traceW,
    height: traceH,
  };
}

/** @param {CanvasRenderingContext2D} ctx */
function paintLines(ctx, traced, width, height, lineWidth, opaque) {
  ctx.clearRect(0, 0, width, height);
  if (opaque) {
    ctx.fillStyle = params.bg;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.strokeStyle = params.ink;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  strokePaths(ctx, traced.paths, width / traced.width);
}

function updateLineLayer() {
  const { width, height } = viewportSize();
  const ratio = Math.min(window.devicePixelRatio, 2);

  if (linesDirty || !tracedLines) {
    tracedLines = traceLines(width, height, params.minLine);
    linesDirty = false;
  }

  lineLayer.style.width = `${width}px`;
  lineLayer.style.height = `${height}px`;
  if (lineLayer.width !== Math.round(width * ratio)) {
    lineLayer.width = Math.round(width * ratio);
    lineLayer.height = Math.round(height * ratio);
  }

  lineContext.setTransform(ratio, 0, 0, ratio, 0, 0);
  paintLines(
    lineContext,
    tracedLines,
    width,
    height,
    params.lineWidth,
    Math.round(params.lines) === 1
  );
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

const material = buildPlateMaterial(params.color, params.roughness, params.detail);

const restPos = Array.from({ length: MAX_PLATES }, () => new THREE.Vector3());
const restQuat = Array.from({ length: MAX_PLATES }, () => new THREE.Quaternion());
const livePos = Array.from({ length: MAX_PLATES }, () => new THREE.Vector3());
const lift = new Float32Array(MAX_PLATES);
const liftVel = new Float32Array(MAX_PLATES);
const target = new Float32Array(MAX_PLATES);
/* Where each plate has been left. A drag adds to this and stays there, so the
   sequence can be sculpted rather than only poked. */
const offset = new Float32Array(MAX_PLATES);

/* Separate meshes rather than one InstancedMesh: the BVH the path tracer
   builds does not expand instances, and 96 draw calls cost nothing here. */
const plateGroup = new THREE.Group();
scene.add(plateGroup);
const plates = [];

const shapes = {};
let shape = { variants: [], radiusX: 1.07, radiusZ: 1.07, round: true };
let hovered = -1;

const tmpQuat = new THREE.Quaternion();
const tiltAxis = new THREE.Vector3(1, 0, 0);

new GLTFLoader().load("/plate.glb", (gltf) => {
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
  shape = params.shape >= 0.5 ? shapes.paper : shapes.plate;

  for (let i = 0; i < MAX_PLATES; i++) {
    const mesh = new THREE.Mesh(shape.variants[i % shape.variants.length], material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.visible = i < params.count;
    plateGroup.add(mesh);
    plates.push(mesh);
  }

  rebuild(true);
});

/**
 * Swap the object the sequence is built from, keeping the arrangement. Sheets
 * are handed out from the variant pool by index, so neighbours never carry the
 * same curl.
 */
function setShape(rebuildPaper = false) {
  if (!shapes.plate) return;

  if (rebuildPaper) {
    for (const geometry of shapes.paper.variants) geometry.dispose();
    shapes.paper = paperShape(params.curl, params.thick);
  }

  shape = params.shape >= 0.5 ? shapes.paper : shapes.plate;
  for (let i = 0; i < plates.length; i++) {
    plates[i].geometry = shape.variants[i % shape.variants.length];
  }

  /* Paper is thin enough to pass light, and that is a large part of reading as
     paper rather than as a white card: a sheet with a lit one behind it glows
     along the overlap instead of going flat grey. Glazed china does not. */
  const paper = shape.name === "paper";
  material.transmission = paper ? 0.3 : 0;
  material.thickness = paper ? 0.06 : 0;
  material.ior = paper ? 1.33 : 1.5;
  material.sheen = paper ? 0 : 0.3;
  material.needsUpdate = true;

  rebuild();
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
  computeLayout(params, shape.radiusX * 2, restPos, restQuat);
  for (let i = 0; i < params.count; i++) livePos[i].copy(restPos[i]);
  // plates dropped by a lower count must not come back still displaced
  for (let i = params.count; i < MAX_PLATES; i++) {
    lift[i] = 0;
    liftVel[i] = 0;
    offset[i] = 0;
  }
  for (let i = 0; i < plates.length; i++) plates[i].visible = i < params.count;

  const { center, radius, axis, side } = layoutBounds(
    restPos,
    params.count,
    Math.max(shape.radiusX, shape.radiusZ)
  );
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

  const extent = Math.max(shape.radiusX, shape.radiusZ);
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
  linesDirty = true;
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
    -shape.radiusX * 8,
    shape.radiusX * 12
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
  if (!plates.length || !pointerInside) return -1;

  let best = -1;
  let bestDepth = Infinity;

  for (let i = 0; i < params.count; i++) {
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
 * Every setting — layout, lighting, colours, camera — round-trips through one
 * string. It goes in the URL hash, in localStorage so a bare reload comes back
 * as you left it, and in a field in the panel you can copy out and paste back.
 */
const NUMERIC_KEYS = [
  "shape",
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
  for (const key of ["color", "bg", "ink"]) {
    const value = values.get(key);
    if (value) params[key] = value.startsWith("#") ? value : `#${value}`;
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
  const luminance =
    0.2126 * themeColor.r + 0.7152 * themeColor.g + 0.0722 * themeColor.b;
  document.body.dataset.theme = luminance < 0.16 ? "dark" : "light";
}

const settingsField = document.getElementById("settings");
const f2 = (v) => v.toFixed(2);

readSettings();

// form
bindSlider("count", "count", (v) => String(v), () => rebuild());
bindSlider("spread", "spread", f2, () => rebuild());
bindSlider("curve", "curve", f2, () => rebuild());
bindSlider("rise", "rise", f2, () => rebuild());
bindSlider("tilt", "tilt", (v) => `${v}°`, () => rebuild());
bindSlider("thick", "thick", f2, () => {
  if (params.shape >= 0.5) setShape(true);
  else markChanged();
});
// motion
bindSlider("brush", "brush", (v) => v.toFixed(1), () => markChanged());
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
  material.roughness = params.roughness;
  markChanged(false);
});
bindSlider("width", "width", (v) => String(Math.round(v)), () => {});
bindSlider("over", "over", (v) => `${Math.round(v)}x`, () => {});

const shapeSelect = document.getElementById("shape");
const syncShape = () => {
  shapeSelect.value = params.shape >= 0.5 ? "1" : "0";
};
syncShape();
syncers.push(syncShape);
shapeSelect.addEventListener("change", () => {
  params.shape = parseFloat(shapeSelect.value);
  setShape();
  writeHash();
});

// regenerating six sheets is a few milliseconds, so it can ride the slider
bindSlider("curl", "curl", f2, () => {
  if (params.shape >= 0.5) setShape(true);
});
bindSlider("twist", "twist", (v) => `${Math.round(v)}°`, () => rebuild());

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
bindSlider("minLine", "minLine", (v) => `${Math.round(v)}px`, () => markChanged(false));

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
bindSlider("shots", "shots", (v) => String(Math.round(v)), () => {});
bindSlider("detail", "detail", f2, () => {
  material.userData.setDetail(params.detail);
  markChanged(false);
});
// the material was built before the saved settings were read
material.roughness = params.roughness;
material.userData.setDetail(params.detail);
bindColor("color", "color", (value) => material.color.set(value));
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
  material.roughness = params.roughness;
  material.userData.setDetail(params.detail);
  syncSliders();
  setShape(true);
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
let exportScale = 1; // output size relative to the window, for line weights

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
  exportScale = outW / frame.width;

  exportRestore = { pixelRatio: renderer.getPixelRatio(), renderScale: pathTracer.renderScale };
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

    const linesOnly = Math.round(params.lines) === 1;
    if (!(params.lines >= 0.5 && linesOnly)) {
      ctx.drawImage(canvas, 0, 0, out.width, out.height);
    }

    // strokes go on as strokes, at the output size, so an export carries the
    // same curves the screen does rather than a scaled copy of its pixels
    if (params.lines >= 0.5) {
      const traced = traceLines(out.width, out.height, params.minLine * exportScale);
      const opaque = linesOnly && params.alpha < 0.5;
      if (linesOnly && !opaque) ctx.clearRect(0, 0, out.width, out.height);
      paintLines(ctx, traced, out.width, out.height, params.lineWidth * exportScale, opaque);
    }

    const link = document.createElement("a");
    link.download = `plate-flow-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.png`;
    link.href = out.toDataURL("image/png");
    link.click();
  }

  exporting = false;
  exportPhase = "idle";
  exportOversample = 1;
  exportScale = 1;
  exportCancel = false;
  linesDirty = true;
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
      });
      const paths = traceMask(mask.pixels, mask.width, mask.height, { minLength: traced });
      const svg = buildSVG(paths, {
        width: outW,
        height: outH,
        scale: traceW / outW,
        stroke: params.ink,
        strokeWidth: +(params.lineWidth * (outW / frame.width)).toFixed(2),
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

  hovered = dragIndex >= 0 ? dragIndex : pickPlate();
  if (dragIndex < 0) canvas.style.cursor = hovered >= 0 ? "grab" : "";

  // spring each plate towards the wave the dragged plate is driving
  const omega = 18;
  const zeta = THREE.MathUtils.lerp(1.0, 0.3, params.bounce);
  for (let i = 0; i < params.count; i++) {
    target[i] =
      offset[i] + (dragIndex < 0 ? 0 : brushWeight(Math.abs(i - dragIndex)) * dragAmount);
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
      const float = params.lines >= 0.5 ? 0 : Math.sin(time * 0.5 + i * 0.55) * 0.07;
      const h = lift[i];
      const mesh = plates[i];
      if (!mesh) break;

      mesh.position.copy(restPos[i]).addScaledVector(UP, h + float);
      livePos[i].copy(mesh.position);
      // displaced plates lean and swell a hair, so a pull reads as a gesture
      tmpQuat.setFromAxisAngle(tiltAxis, h * 0.05 + float * 0.12);
      mesh.quaternion.copy(restQuat[i]).multiply(tmpQuat);
      const s = 1 + h * 0.012;
      // paper carries its thickness in the geometry, so scaling Y here would
      // only flatten its curl
      mesh.scale.set(s, shape.name === "paper" ? s : s * params.thick, s);
    }
  }

  const busy = dragIndex >= 0 || cameraMoved || !settled();
  if (busy) {
    idleSince = 0;
  } else if (idleSince === 0) {
    idleSince = now;
  }

  // lines are only redrawn once nothing is moving; until then the last set
  // stays up, which is steadier than retracing a scene mid-drag
  if (params.lines >= 0.5 && !exporting) {
    lineLayer.style.display = "block";
    if (linesDirty && !busy && idleSince && now - idleSince > 120) updateLineLayer();
  } else if (!exporting) {
    lineLayer.style.display = "none";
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
      // lines are traced and painted at the output size inside finishExport
      else if (done >= exportSamples) finishExport(true);
    } else {
      composer.render();
      finishExport(!exportCancel);
    }
  } else if (mode === "tracing" && tracerReady) {
    pathTracer.renderSample();
    setStatus(`path traced · ${Math.round(pathTracer.samples)} samples`);
  } else {
    composer.render();
    if (building) {
      setStatus("preparing path trace");
    } else if (
      params.trace >= 0.5 &&
      Math.round(params.lines) !== 1 && // nothing to trace for: lines replace it
      plates.length &&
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
