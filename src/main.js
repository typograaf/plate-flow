import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";

import { buildEnvironment, buildBackdrop, buildLights, fitKeyLight } from "./environment.js";
import { buildPlateMaterial } from "./material.js";
import { computeLayout, layoutBounds, defaultView } from "./layout.js";

const MAX_PLATES = 96;
const UP = new THREE.Vector3(0, 1, 0);

const params = {
  count: 20,
  spread: 0.42,
  curve: 0.06,
  rise: 0,
  tilt: 22,
  thick: 2.0,
  lift: 2.2,
  bounce: 0.55,
  color: "#e8384c",
};

/* Camera angle from the URL, if the link carried one. */
const view = { az: null, pol: null };

/* Brush is measured in plates either side of the hovered one. */
let brush = 3;
const BRUSH_MIN = 0;
const BRUSH_MAX = 16;

// ---------------------------------------------------------------- renderer --

const canvas = document.getElementById("stage");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, window.innerWidth / window.innerHeight, 0.1, 200);
camera.position.set(1.5, 3.4, 10.5);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.075;
controls.enableZoom = false; // the wheel drives the brush instead
controls.enablePan = false;
controls.rotateSpeed = 0.55;
controls.minPolarAngle = 0.25;
controls.maxPolarAngle = Math.PI - 0.35;

const backdrop = buildBackdrop();
scene.add(backdrop);
const lights = buildLights(scene);
buildEnvironment(renderer, scene);

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth, window.innerHeight),
  0.22, // strength
  0.7, // radius
  0.92 // threshold
);
composer.addPass(bloom);
composer.addPass(new OutputPass());

// ------------------------------------------------------------------ plates --

const material = buildPlateMaterial(params.color);

const restPos = Array.from({ length: MAX_PLATES }, () => new THREE.Vector3());
const restQuat = Array.from({ length: MAX_PLATES }, () => new THREE.Quaternion());
const livePos = Array.from({ length: MAX_PLATES }, () => new THREE.Vector3());
const lift = new Float32Array(MAX_PLATES);
const liftVel = new Float32Array(MAX_PLATES);
const target = new Float32Array(MAX_PLATES);

let plates = null;
let plateRadius = 1.07;
let hovered = -1;

const dummy = new THREE.Object3D();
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

  geometry.center();
  geometry.computeBoundingBox();
  plateRadius =
    Math.max(
      geometry.boundingBox.max.x - geometry.boundingBox.min.x,
      geometry.boundingBox.max.z - geometry.boundingBox.min.z
    ) / 2;

  plates = new THREE.InstancedMesh(geometry, material, MAX_PLATES);
  plates.castShadow = true;
  plates.receiveShadow = true;
  plates.frustumCulled = false;
  plates.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

  // barely-there per-plate tonal variation, as in the reference
  const c = new THREE.Color();
  for (let i = 0; i < MAX_PLATES; i++) {
    const v = 0.94 + Math.random() * 0.12;
    c.setRGB(v, v, v);
    plates.setColorAt(i, c);
  }
  plates.instanceColor.needsUpdate = true;

  scene.add(plates);
  rebuild(true);
});

function rebuild(frameCamera = false) {
  computeLayout(params, plateRadius * 2, restPos, restQuat);
  for (let i = 0; i < params.count; i++) livePos[i].copy(restPos[i]);
  // plates dropped by a lower count must not come back still displaced
  for (let i = params.count; i < MAX_PLATES; i++) {
    lift[i] = 0;
    liftVel[i] = 0;
  }
  if (plates) plates.count = params.count;

  const { center, radius, axis, side } = layoutBounds(restPos, params.count, plateRadius);
  fitKeyLight(lights.key, center, radius);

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

  controls.target.copy(center);
  camera.position.copy(center).addScaledVector(dir, fitDistance(dir, center));
  controls.update();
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
  // edges horizontally while keeping headroom for a lifted plate
  const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * 1.02;
  const tanH = tanV * camera.aspect * 1.18;

  fitRight.crossVectors(UP, dir).normalize();
  if (fitRight.lengthSq() < 1e-6) fitRight.set(1, 0, 0);
  fitUp.crossVectors(dir, fitRight).normalize();

  // half-extent to keep clear around each plate: the disc itself, plus enough
  // headroom that a lifted plate does not shoot out of frame
  const r = plateRadius + params.lift * 0.6;
  let distance = plateRadius * 4;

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

canvas.addEventListener("pointermove", (e) => {
  pointer.x = (e.clientX / window.innerWidth) * 2 - 1;
  pointer.y = -(e.clientY / window.innerHeight) * 2 + 1;
  pointerInside = true;
});
canvas.addEventListener("pointerleave", () => {
  pointerInside = false;
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    brush = THREE.MathUtils.clamp(brush - step * 0.012, BRUSH_MIN, BRUSH_MAX);
    updateBrushHud();
    writeHash();
  },
  { passive: false }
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
  if (!plates || !pointerInside) return -1;

  let best = -1;
  let bestDepth = Infinity;

  for (let i = 0; i < params.count; i++) {
    pickCenter.copy(livePos[i]).project(camera);
    if (pickCenter.z > 1) continue; // behind the camera

    pickEdgeX
      .copy(PLATE_X)
      .applyQuaternion(restQuat[i])
      .multiplyScalar(plateRadius)
      .add(livePos[i])
      .project(camera);
    pickEdgeZ
      .copy(PLATE_Z)
      .applyQuaternion(restQuat[i])
      .multiplyScalar(plateRadius)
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
    if (alpha * alpha + beta * beta > 1) continue;

    if (pickCenter.z < bestDepth) {
      bestDepth = pickCenter.z;
      best = i;
    }
  }
  return best;
}

/** Raised cosine bell over sequence index — the brush profile. */
function brushWeight(distance) {
  if (brush < 0.5) return distance === 0 ? 1 : 0;
  const d = distance / brush;
  if (d >= 1) return 0;
  return 0.5 * (1 + Math.cos(Math.PI * d));
}

// --------------------------------------------------------------------- hud --

const brushValue = document.getElementById("brushValue");
const brushFill = document.getElementById("brushFill");

function updateBrushHud() {
  const affected = Math.min(params.count, 2 * Math.floor(Math.max(brush, 0.5)) + 1);
  brushValue.textContent = affected;
  brushFill.style.width = `${(brush / BRUSH_MAX) * 100}%`;
}

const panel = document.getElementById("panel");
document.getElementById("panelToggle").addEventListener("click", () => {
  const collapsed = panel.dataset.collapsed === "true";
  panel.dataset.collapsed = String(!collapsed);
});

/* Every setting lives in the URL hash, so an arrangement you like is a link. */
const NUMERIC_KEYS = ["count", "spread", "curve", "rise", "tilt", "thick", "lift", "bounce"];

function readHash() {
  const hash = new URLSearchParams(window.location.hash.slice(1));
  for (const key of NUMERIC_KEYS) {
    const raw = hash.get(key);
    if (raw !== null && Number.isFinite(parseFloat(raw))) params[key] = parseFloat(raw);
  }
  const color = hash.get("color");
  if (color) params.color = color.startsWith("#") ? color : `#${color}`;
  const b = hash.get("brush");
  if (b !== null && Number.isFinite(parseFloat(b))) {
    brush = THREE.MathUtils.clamp(parseFloat(b), BRUSH_MIN, BRUSH_MAX);
  }
  const az = parseFloat(hash.get("az"));
  const pol = parseFloat(hash.get("pol"));
  if (Number.isFinite(az) && Number.isFinite(pol)) {
    view.az = az;
    view.pol = pol;
  }
}

let hashTimer = 0;
function writeHash() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(() => {
    const hash = new URLSearchParams();
    for (const key of NUMERIC_KEYS) hash.set(key, String(params[key]));
    hash.set("color", params.color.replace("#", ""));
    hash.set("brush", brush.toFixed(1));
    const spherical = new THREE.Spherical().setFromVector3(
      new THREE.Vector3().subVectors(camera.position, controls.target)
    );
    hash.set("az", spherical.theta.toFixed(3));
    hash.set("pol", spherical.phi.toFixed(3));
    window.history.replaceState(null, "", `#${hash.toString()}`);
  }, 250);
}

const sliders = [];

function bindSlider(id, key, format, needsRebuild = true) {
  const input = document.getElementById(id);
  const out = document.getElementById(`${id}Out`);
  const sync = () => {
    input.value = params[key];
    out.textContent = format(params[key]);
  };
  sync();
  sliders.push(sync);
  input.addEventListener("input", () => {
    params[key] = parseFloat(input.value);
    out.textContent = format(params[key]);
    if (needsRebuild) rebuild();
    updateBrushHud();
    writeHash();
  });
}

const f2 = (v) => v.toFixed(2);
readHash();
bindSlider("count", "count", (v) => String(v));
bindSlider("spread", "spread", f2);
bindSlider("curve", "curve", f2);
bindSlider("rise", "rise", f2);
bindSlider("tilt", "tilt", (v) => `${v}°`);
bindSlider("thick", "thick", f2, false);
bindSlider("lift", "lift", f2, false);
bindSlider("bounce", "bounce", f2, false);

const colorInput = document.getElementById("color");
const colorOut = document.getElementById("colorOut");
colorInput.value = params.color;
colorOut.textContent = params.color;
material.color.set(params.color);
colorInput.addEventListener("input", () => {
  params.color = colorInput.value;
  colorOut.textContent = colorInput.value;
  material.color.set(colorInput.value);
  writeHash();
});

updateBrushHud();
controls.addEventListener("end", writeHash);

// -------------------------------------------------------------------- loop --

const clock = new THREE.Clock();

function animate() {
  const dt = Math.min(clock.getDelta(), 1 / 30);
  const time = clock.elapsedTime;

  hovered = pickPlate();

  // spring each plate towards its brush target
  const omega = 15;
  const zeta = THREE.MathUtils.lerp(1.0, 0.3, params.bounce);
  for (let i = 0; i < params.count; i++) {
    target[i] = hovered < 0 ? 0 : brushWeight(Math.abs(i - hovered)) * params.lift;
    const accel = omega * omega * (target[i] - lift[i]) - 2 * zeta * omega * liftVel[i];
    liftVel[i] += accel * dt;
    lift[i] += liftVel[i] * dt;
  }

  if (plates) {
    for (let i = 0; i < params.count; i++) {
      const float = Math.sin(time * 0.5 + i * 0.55) * 0.07;
      const h = lift[i];

      dummy.position.copy(restPos[i]).addScaledVector(UP, h + float);
      livePos[i].copy(dummy.position);
      // lifted plates lean and swell a hair, so a lift reads as a gesture
      tmpQuat.setFromAxisAngle(tiltAxis, h * 0.06 + float * 0.12);
      dummy.quaternion.copy(restQuat[i]).multiply(tmpQuat);
      const s = 1 + h * 0.015;
      dummy.scale.set(s, s * params.thick, s);
      dummy.updateMatrix();
      plates.setMatrixAt(i, dummy.matrix);
    }
    plates.instanceMatrix.needsUpdate = true;
  }

  controls.update();
  composer.render();
  requestAnimationFrame(animate);
}
animate();

// ------------------------------------------------------------------ resize --

function onResize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
  composer.setSize(w, h);
  backdrop.material.uniforms.aspect.value = w / h;
}
window.addEventListener("resize", onResize);
onResize();
