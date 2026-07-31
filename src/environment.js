import * as THREE from "three";
import { RectAreaLightUniformsLib } from "three/examples/jsm/lights/RectAreaLightUniformsLib.js";
import { GradientEquirectTexture } from "three-gpu-pathtracer";

/**
 * Equirectangular studio environment, painted procedurally so the tool ships
 * with no HDRI dependency. Mostly dark with a single dominant softbox: that
 * contrast is what keeps the subject from washing out, and it gives the plates
 * one clear bright side and one dark side.
 *
 * The raster path needs this PMREM-filtered; the path tracer needs the raw
 * equirect, so both are returned and swapped per mode.
 */
function makeEnvTexture() {
  const w = 1024;
  const h = 512;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d");

  const grad = g.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, "#6e7479");
  grad.addColorStop(0.42, "#33373b");
  grad.addColorStop(1, "#1a1d1f");
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);

  const blob = (x, y, rx, ry, color, alpha) => {
    g.save();
    g.globalAlpha = alpha;
    g.translate(x, y);
    g.scale(1, ry / rx);
    const rg = g.createRadialGradient(0, 0, 0, 0, 0, rx);
    rg.addColorStop(0, color);
    rg.addColorStop(0.55, color);
    rg.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = rg;
    g.fillRect(-rx, -rx, rx * 2, rx * 2);
    g.restore();
  };

  // the key softbox — big, tall, upper left
  blob(w * 0.26, h * 0.24, w * 0.17, h * 0.5, "rgba(255,252,246,1)", 1);
  // weak cool fill opposite it, just enough to shape the dark side
  blob(w * 0.78, h * 0.36, w * 0.13, h * 0.28, "rgba(178,196,208,1)", 0.42);
  // floor bounce
  blob(w * 0.5, h * 0.97, w * 0.34, h * 0.2, "rgba(196,198,198,1)", 0.55);

  // Handed over as raw linear samples, not a CanvasTexture: the path tracer
  // reads the pixel data directly to build its importance-sampling tables, and
  // a canvas-backed texture has no `image.data` for it to read.
  const pixels = g.getImageData(0, 0, w, h).data;
  const data = new Float32Array(w * h * 4);
  for (let i = 0; i < data.length; i++) {
    const v = pixels[i] / 255;
    data[i] =
      i % 4 === 3 ? v : v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }

  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.FloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export function buildEnvironment(renderer, scene) {
  const equirect = makeEnvTexture();
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const filtered = pmrem.fromEquirectangular(equirect).texture;
  pmrem.dispose();

  scene.environment = filtered;
  return { equirect, filtered };
}

/**
 * Backdrop. An equirect gradient rather than a screen-space quad, because the
 * path tracer shades missed rays with `scene.background` — this way both
 * renderers show exactly the same backdrop, and it stays out of the BVH.
 */
export function buildBackdrop(scene, color) {
  const texture = new GradientEquirectTexture(512);
  setBackdropColor(texture, color);
  scene.background = texture;
  return texture;
}

export function setBackdropColor(texture, color) {
  const top = new THREE.Color(color);
  const bottom = top.clone().multiplyScalar(0.72);
  texture.topColor.copy(top);
  texture.bottomColor.copy(bottom);
  texture.update();
}

export function buildLights(scene) {
  RectAreaLightUniformsLib.init();

  const key = new THREE.DirectionalLight(0xfff3e4, 3.4);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.bias = -0.0003;
  key.shadow.normalBias = 0.025;
  scene.add(key);
  scene.add(key.target);

  const softbox = new THREE.RectAreaLight(0xfff2e2, 1.5, 10, 10);
  scene.add(softbox);

  const fill = new THREE.DirectionalLight(0xb9cddb, 0.22);
  scene.add(fill);

  const bounce = new THREE.DirectionalLight(0xffb488, 0.35);
  scene.add(bounce);

  const ambient = new THREE.HemisphereLight(0xe4e8ea, 0x6b6560, 0.1);
  scene.add(ambient);

  return { softbox, key, fill, bounce, ambient };
}

const COOL = new THREE.Color("#cfe2ff");
const WARM = new THREE.Color("#ffcb92");
const keyColor = new THREE.Color();

/**
 * One set of light controls drives two renderers, which need different rigs to
 * land on the same look.
 *
 * Rasterising: the shadow-casting directional light has to dominate, since an
 * area light doing most of the work leaves the image flat and shadowless, and
 * the extra warm bounce stands in for inter-reflection that never happens.
 *
 * Path tracing: the environment is a real light source, shadows come out soft
 * on their own, and light genuinely bounces between the plates — so the fakes
 * come off and the hard key drops right back, or everything doubles up.
 */
export function applyLighting(lights, scene, renderer, params, mode) {
  const traced = mode === "traced";
  keyColor.lerpColors(COOL, WARM, THREE.MathUtils.clamp(params.warmth, 0, 1));

  lights.key.color.copy(keyColor);
  lights.key.intensity = params.key * (traced ? 0.32 : 1);
  lights.softbox.color.copy(keyColor);
  lights.softbox.intensity = params.key * (traced ? 0.94 : 0.44);

  // fill and bounce are raster-only stand-ins for light the tracer computes
  lights.fill.intensity = traced ? 0 : 0.16 + params.ambient * 0.1;
  lights.bounce.intensity = traced ? 0 : params.ambient * 0.28;
  lights.ambient.intensity = traced ? 0 : params.ambient * 0.09;

  scene.environmentIntensity = params.ambient;
  renderer.toneMappingExposure = params.exposure;

  // one softness control: a broader source and a wider shadow blur together
  lights.key.shadow.radius = 1 + params.softness * 22;
  lights.key.shadow.blurSamples = 24;
}

const keyDir = new THREE.Vector3();
const FILL_DIR = new THREE.Vector3(0.7, 0.15, -0.6).normalize();
const BOUNCE_DIR = new THREE.Vector3(0.25, -0.75, 0.6).normalize();

/** Key direction from the panel's azimuth and elevation, in degrees. */
export function keyDirection(params) {
  const az = THREE.MathUtils.degToRad(params.angle);
  const el = THREE.MathUtils.degToRad(params.height);
  return keyDir.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
}

/**
 * The sequence can be tens of units long, so the lights and the shadow frustum
 * have to be refitted whenever the layout or the key direction changes, or the
 * far half of the row falls outside the shadow map.
 */
export function fitLights(lights, center, radius, params) {
  const distance = radius * 2.2 + 6;
  const dir = keyDirection(params);

  const size = radius * (0.5 + params.softness * 2.4);
  lights.softbox.width = size;
  lights.softbox.height = size;
  lights.softbox.position.copy(center).addScaledVector(dir, distance * 0.7);
  lights.softbox.lookAt(center);

  lights.key.position.copy(center).addScaledVector(dir, distance);
  lights.key.target.position.copy(center);
  lights.key.target.updateMatrixWorld();

  lights.fill.position.copy(center).addScaledVector(FILL_DIR, distance);
  lights.bounce.position.copy(center).addScaledVector(BOUNCE_DIR, distance);

  const cam = lights.key.shadow.camera;
  cam.left = -radius * 1.1;
  cam.right = radius * 1.1;
  cam.top = radius * 1.1;
  cam.bottom = -radius * 1.1;
  cam.near = 0.5;
  cam.far = distance + radius * 2;
  cam.updateProjectionMatrix();
}
