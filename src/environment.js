import * as THREE from "three";

/* Palette lifted from the reference frame: pale blue-grey studio backdrop,
   a broad soft key from the upper left, cool fill from the right. */
const BG_TOP = "#eef3f4";
const BG_BOTTOM = "#cfdadd";

/**
 * Equirectangular studio environment, painted procedurally so the tool ships
 * with no HDRI dependency. Two soft sources: a large warm key upper-left and a
 * cooler, wider fill on the right, over a vertical gradient.
 */
function makeEnvTexture() {
  const w = 1024;
  const h = 512;
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d");

  // A studio env is mostly dark with a few bright sources — that contrast is
  // what keeps the reds saturated instead of washing them towards white.
  const grad = g.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, "#5b666b");
  grad.addColorStop(0.45, "#2a3134");
  grad.addColorStop(1, "#141a1c");
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);

  const blob = (x, y, r, color, alpha) => {
    const rg = g.createRadialGradient(x, y, 0, x, y, r);
    rg.addColorStop(0, color);
    rg.addColorStop(1, "rgba(255,255,255,0)");
    g.globalAlpha = alpha;
    g.fillStyle = rg;
    g.fillRect(x - r, y - r, r * 2, r * 2);
    g.globalAlpha = 1;
  };

  // key softbox, upper left of the panorama
  blob(w * 0.24, h * 0.18, w * 0.22, "rgba(255,253,248,1)", 1);
  // cooler secondary on the right, half the punch
  blob(w * 0.74, h * 0.3, w * 0.18, "rgba(214,232,242,1)", 0.6);
  // low bounce so undersides do not go dead
  blob(w * 0.5, h * 0.95, w * 0.34, "rgba(150,164,171,1)", 0.4);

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
        // diagonal ramp: brightest towards the upper left, matching the key light
        float ramp = smoothstep(0.0, 1.0, vUv.y * 0.82 + (1.0 - vUv.x) * 0.18);
        vec3 col = mix(cBottom, cTop, ramp);

        // soft glow where the key sits
        vec2 q = (vUv - vec2(0.2, 0.88));
        q.x *= aspect;
        col += vec3(0.05, 0.055, 0.06) * exp(-dot(q, q) * 2.6);

        // gentle vignette to sink the corners
        vec2 v = vUv - 0.5;
        v.x *= aspect;
        col *= 1.0 - 0.16 * smoothstep(0.32, 0.95, length(v));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1000;
  return mesh;
}

const KEY_DIR = new THREE.Vector3(-0.55, 0.78, 0.3).normalize();

export function buildLights(scene) {
  const key = new THREE.DirectionalLight(0xfff4e8, 3.4);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 4;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.03;
  scene.add(key);
  scene.add(key.target);

  const rim = new THREE.DirectionalLight(0xcfe6f5, 0.55);
  rim.position.set(7, 2.0, -7);
  scene.add(rim);

  const ambient = new THREE.HemisphereLight(0xdfeaee, 0x6d7a80, 0.22);
  scene.add(ambient);

  return { key, rim, ambient };
}

/**
 * The sequence can be 30+ units long, so the shadow frustum has to be refitted
 * whenever the layout changes or the far half of the row loses its shadows.
 */
export function fitKeyLight(key, center, radius) {
  const distance = radius * 2.2 + 6;
  key.position.copy(center).addScaledVector(KEY_DIR, distance);
  key.target.position.copy(center);
  key.target.updateMatrixWorld();

  const cam = key.shadow.camera;
  cam.left = -radius * 1.15;
  cam.right = radius * 1.15;
  cam.top = radius * 1.15;
  cam.bottom = -radius * 1.15;
  cam.near = 0.5;
  cam.far = distance + radius * 2;
  cam.updateProjectionMatrix();
}
