import * as THREE from "three";
import { RectAreaLightUniformsLib } from "three/examples/jsm/lights/RectAreaLightUniformsLib.js";

/* Neutral light-grey studio backdrop, brightest behind the key. */
const BG_TOP = "#e7e7e7";
const BG_BOTTOM = "#c4c6c7";

/**
 * Equirectangular studio environment, painted procedurally so the tool ships
 * with no HDRI dependency. Mostly dark with a single dominant softbox: that
 * contrast is what keeps the colour saturated instead of washing it out, and
 * it gives the plates one clear bright side and one dark side.
 */
function makeEnvTexture() {
  const w = 1024;
  const h = 512;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d");

  const grad = g.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, "#4c5054");
  grad.addColorStop(0.42, "#22262a");
  grad.addColorStop(1, "#0d0f11");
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
  blob(w * 0.5, h * 0.97, w * 0.3, h * 0.16, "rgba(126,124,120,1)", 0.5);

  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function buildEnvironment(renderer, scene) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const src = makeEnvTexture();
  const env = pmrem.fromEquirectangular(src).texture;
  scene.environment = env;
  src.dispose();
  pmrem.dispose();
  return env;
}

/** Screen-space gradient backdrop drawn behind everything, camera-independent. */
export function buildBackdrop() {
  const material = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      cTop: { value: new THREE.Color(BG_TOP).convertSRGBToLinear() },
      cBottom: { value: new THREE.Color(BG_BOTTOM).convertSRGBToLinear() },
      aspect: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 1.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 cTop;
      uniform vec3 cBottom;
      uniform float aspect;
      varying vec2 vUv;

      void main() {
        // diagonal ramp: brightest towards the upper left, where the key sits
        float ramp = smoothstep(0.0, 1.0, vUv.y * 0.72 + (1.0 - vUv.x) * 0.28);
        vec3 col = mix(cBottom, cTop, ramp);

        // soft pool of light behind the subject
        vec2 q = (vUv - vec2(0.26, 0.82));
        q.x *= aspect;
        col += vec3(0.055, 0.055, 0.052) * exp(-dot(q, q) * 2.2);

        // gentle vignette to sink the corners
        vec2 v = vUv - 0.5;
        v.x *= aspect;
        col *= 1.0 - 0.2 * smoothstep(0.3, 0.95, length(v));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  return mesh;
}

const KEY_DIR = new THREE.Vector3(-0.62, 0.66, 0.42).normalize();
const FILL_DIR = new THREE.Vector3(0.7, 0.15, -0.6).normalize();
const BOUNCE_DIR = new THREE.Vector3(0.25, -0.75, 0.6).normalize();

export function buildLights(scene) {
  RectAreaLightUniformsLib.init();

  // The key has to be the dominant source, because it is the only one that
  // casts shadows — an area light doing most of the lighting looks flat and
  // shadowless no matter how good the shadow map is.
  const key = new THREE.DirectionalLight(0xfff3e4, 3.4);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.radius = 11;
  key.shadow.blurSamples = 24;
  key.shadow.bias = -0.0003;
  key.shadow.normalBias = 0.025;
  scene.add(key);
  scene.add(key.target);

  // The softbox sits in the same place and only shapes the speculars: a broad
  // source is what gives the long gradual sheen across a face.
  const softbox = new THREE.RectAreaLight(0xfff2e2, 1.5, 10, 10);
  scene.add(softbox);

  const fill = new THREE.DirectionalLight(0xb9cddb, 0.22);
  scene.add(fill);

  // Stand-in for the light the plates bounce into each other — the warm glow
  // in the reference's shadows is inter-reflection, which rasterising misses.
  const bounce = new THREE.DirectionalLight(0xff9a5c, 0.35);
  scene.add(bounce);

  const ambient = new THREE.HemisphereLight(0xe4e8ea, 0x6b6560, 0.1);
  scene.add(ambient);

  return { softbox, key, fill, bounce, ambient };
}

/**
 * The sequence can be tens of units long, so the lights and the shadow frustum
 * have to be refitted whenever the layout changes, or the far half of the row
 * falls outside the shadow map.
 */
export function fitLights(lights, center, radius) {
  const distance = radius * 2.2 + 6;

  lights.softbox.width = radius * 1.5;
  lights.softbox.height = radius * 1.5;
  lights.softbox.position.copy(center).addScaledVector(KEY_DIR, distance * 0.7);
  lights.softbox.lookAt(center);

  lights.key.position.copy(center).addScaledVector(KEY_DIR, distance);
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
