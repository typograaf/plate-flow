import * as THREE from "three";
import { FullScreenQuad } from "three/examples/jsm/postprocessing/Pass.js";

/**
 * Line extraction.
 *
 * Outlines are not a shading problem, so this does not touch the lit render at
 * all. The scene is drawn once more with a normal material into a target that
 * also keeps its depth, and the lines are found afterwards by looking for
 * discontinuities in those two buffers:
 *
 * - a jump in depth is a silhouette — an edge where the surface ends, whether
 *   against the background or against something behind it
 * - a turn in the normal is a crease — the fold of a curled sheet, the rim of
 *   a plate, the interior lines that make a drawing readable
 *
 * Doing it in screen space rather than from the geometry means silhouettes come
 * out view-dependent and correct, which is the whole point: the outline of a
 * curved sheet is not an edge that exists in its mesh.
 *
 * The detector answers with a strength, not a stroke, and drawing that directly
 * gives lines that fade in and out and taper away wherever the signal weakens.
 * So it is thresholded to a hard one-pixel mask, and the mask is then grown by
 * a fixed radius. Growing a mask by a disc is what makes every stroke the same
 * width regardless of how strong its edge was, and it rounds the ends and the
 * corners for nothing, because the end of a dilated line is a half-disc.
 *
 * The growth is a Euclidean distance transform, which is separable: the least
 * dx² + dy² over a square window is the least dy² added to the least dx² of
 * each row. So it costs two cheap one-dimensional passes rather than a
 * quadratic one, and is exact rather than an approximation to a disc.
 */

const MAX_RADIUS = 8; // in pixels; the shader loops are bounded at compile time
const NO_EDGE = 4096; // stands in for infinity, and survives a half-float target

export class LinePass {
  constructor() {
    this.normalMaterial = new THREE.MeshNormalMaterial();

    const depthTexture = new THREE.DepthTexture(1, 1);
    depthTexture.type = THREE.UnsignedIntType;
    this.normalTarget = new THREE.WebGLRenderTarget(1, 1, {
      depthTexture,
      depthBuffer: true,
      stencilBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    });

    const buffer = () =>
      new THREE.WebGLRenderTarget(1, 1, {
        depthBuffer: false,
        stencilBuffer: false,
        type: THREE.HalfFloatType,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
      });
    this.maskTarget = buffer();
    this.distTarget = buffer();

    const screenVertex = /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `;

    /* 1. find the edges, and answer yes or no rather than how much */
    this.edgeMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tNormal: { value: this.normalTarget.texture },
        tDepth: { value: depthTexture },
        texel: { value: new THREE.Vector2() },
        cameraNear: { value: 0.5 },
        cameraFar: { value: 400 },
        depthSensitivity: { value: 0.5 },
        normalSensitivity: { value: 0.6 },
      },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        #include <packing>

        uniform sampler2D tNormal;
        uniform sampler2D tDepth;
        uniform vec2 texel;
        uniform float cameraNear;
        uniform float cameraFar;
        uniform float depthSensitivity;
        uniform float normalSensitivity;

        varying vec2 vUv;

        // distance from the camera in world units, not a 0..1 buffer value
        float viewDepth(vec2 uv) {
          float fragCoordZ = texture2D(tDepth, uv).x;
          return -perspectiveDepthToViewZ(fragCoordZ, cameraNear, cameraFar);
        }

        void main() {
          vec2 o = texel;

          float dc = viewDepth(vUv);
          float d1 = viewDepth(vUv + vec2(o.x, 0.0));
          float d2 = viewDepth(vUv - vec2(o.x, 0.0));
          float d3 = viewDepth(vUv + vec2(0.0, o.y));
          float d4 = viewDepth(vUv - vec2(0.0, o.y));

          vec3 nc = texture2D(tNormal, vUv).rgb * 2.0 - 1.0;

          /*
           * Both tests need a knee, not a slope. An edge is a discontinuity;
           * a smoothly curved surface has a depth gradient and a turning normal
           * at every pixel, and answering those in proportion marks the whole
           * object rather than its edges.
           *
           * The depth threshold also has to open up on surfaces seen close to
           * edge-on, where depth changes fast across a pixel for reasons that
           * have nothing to do with an edge. The view-space normal says how
           * grazing the surface is, so it can pay for itself here.
           */
          float depthDiff = abs(d1 - dc) + abs(d2 - dc) + abs(d3 - dc) + abs(d4 - dc);
          float relative = depthDiff / max(dc, 0.0005);
          float grazing = 1.0 / max(abs(nc.z), 0.12);
          float depthKnee = (0.06 / (1.0 + depthSensitivity * 10.0)) * grazing;

          vec3 n1 = texture2D(tNormal, vUv + vec2(o.x, 0.0)).rgb * 2.0 - 1.0;
          vec3 n2 = texture2D(tNormal, vUv - vec2(o.x, 0.0)).rgb * 2.0 - 1.0;
          vec3 n3 = texture2D(tNormal, vUv + vec2(0.0, o.y)).rgb * 2.0 - 1.0;
          vec3 n4 = texture2D(tNormal, vUv - vec2(0.0, o.y)).rgb * 2.0 - 1.0;

          float normalDiff =
            (1.0 - dot(nc, n1)) + (1.0 - dot(nc, n2)) +
            (1.0 - dot(nc, n3)) + (1.0 - dot(nc, n4));
          float creaseKnee = 0.5 / (1.0 + normalSensitivity * 8.0);

          float covered = step(dc, cameraFar * 0.999);
          bool isEdge = relative > depthKnee || (normalDiff > creaseKnee && covered > 0.5);

          gl_FragColor = vec4(isEdge ? 1.0 : 0.0, 0.0, 0.0, 1.0);
        }
      `,
    });

    /* 2. least squared distance to a marked pixel, along the row */
    this.rowMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tMask: { value: this.maskTarget.texture },
        texel: { value: new THREE.Vector2() },
        radius: { value: 1 },
      },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        uniform sampler2D tMask;
        uniform vec2 texel;
        uniform float radius;
        varying vec2 vUv;

        void main() {
          float best = ${NO_EDGE}.0;
          for (int i = -${MAX_RADIUS}; i <= ${MAX_RADIUS}; i++) {
            float fi = float(i);
            if (abs(fi) > radius) continue;
            if (texture2D(tMask, vUv + vec2(fi * texel.x, 0.0)).r > 0.5) {
              best = min(best, fi * fi);
            }
          }
          gl_FragColor = vec4(best, 0.0, 0.0, 1.0);
        }
      `,
    });

    /* 3. add the column, turn distance into a stroke, and composite */
    this.strokeMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tRows: { value: this.distTarget.texture },
        texel: { value: new THREE.Vector2() },
        radius: { value: 1 },
        halfWidth: { value: 0.5 },
        lineColor: { value: new THREE.Color(0x11161a) },
        bgColor: { value: new THREE.Color(0xffffff) },
        drawBackground: { value: 0 },
        transparentBackground: { value: 0 },
      },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        uniform sampler2D tRows;
        uniform vec2 texel;
        uniform float radius;
        uniform float halfWidth;
        uniform vec3 lineColor;
        uniform vec3 bgColor;
        uniform float drawBackground;
        uniform float transparentBackground;

        varying vec2 vUv;

        void main() {
          float best = ${NO_EDGE}.0;
          for (int i = -${MAX_RADIUS}; i <= ${MAX_RADIUS}; i++) {
            float fi = float(i);
            if (abs(fi) > radius) continue;
            float row = texture2D(tRows, vUv + vec2(0.0, fi * texel.y)).r;
            best = min(best, row + fi * fi);
          }

          // one pixel of falloff at the edge of the stroke, and no taper along
          // it: every point within halfWidth of a marked pixel is solid ink
          float distance = sqrt(best);
          float coverage = 1.0 - smoothstep(halfWidth - 0.5, halfWidth + 0.5, distance);

          if (drawBackground > 0.5 && transparentBackground < 0.5) {
            gl_FragColor = vec4(mix(bgColor, lineColor, coverage), 1.0);
          } else {
            gl_FragColor = vec4(lineColor, coverage);
          }
        }
      `,
    });

    this.quad = new FullScreenQuad(this.edgeMaterial);
  }

  setSize(width, height) {
    this.normalTarget.setSize(width, height);
    this.maskTarget.setSize(width, height);
    this.distTarget.setSize(width, height);
    const texel = new THREE.Vector2(1 / width, 1 / height);
    this.edgeMaterial.uniforms.texel.value.copy(texel);
    this.rowMaterial.uniforms.texel.value.copy(texel);
    this.strokeMaterial.uniforms.texel.value.copy(texel);
  }

  /**
   * @param {object} options
   *   `onlyLines` draws the background too, replacing whatever is on the canvas;
   *   otherwise the lines are laid over what is already there.
   */
  render(renderer, scene, camera, options) {
    const { onlyLines, transparent, width, depth, normal, lineColor, bgColor } = options;

    // 0. normals and depth
    const background = scene.background;
    scene.background = null;
    scene.overrideMaterial = this.normalMaterial;

    const previousTarget = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;
    renderer.setRenderTarget(this.normalTarget);
    renderer.clear(true, true, false);
    renderer.render(scene, camera);

    scene.overrideMaterial = null;
    scene.background = background;

    const halfWidth = Math.max(width, 0.1) / 2;
    const radius = Math.min(Math.ceil(halfWidth + 1), MAX_RADIUS);

    // 1. edges to a hard mask
    const edge = this.edgeMaterial.uniforms;
    edge.cameraNear.value = camera.near;
    edge.cameraFar.value = camera.far;
    edge.depthSensitivity.value = depth;
    edge.normalSensitivity.value = normal;
    this.quad.material = this.edgeMaterial;
    renderer.setRenderTarget(this.maskTarget);
    this.quad.render(renderer);

    // 2. distance along each row
    this.rowMaterial.uniforms.radius.value = radius;
    this.quad.material = this.rowMaterial;
    renderer.setRenderTarget(this.distTarget);
    this.quad.render(renderer);

    // 3. add the column, into a stroke, onto the canvas
    const stroke = this.strokeMaterial.uniforms;
    stroke.radius.value = radius;
    stroke.halfWidth.value = halfWidth;
    stroke.lineColor.value.set(lineColor);
    stroke.bgColor.value.set(bgColor);
    stroke.drawBackground.value = onlyLines ? 1 : 0;
    stroke.transparentBackground.value = transparent ? 1 : 0;
    this.strokeMaterial.blending =
      onlyLines && !transparent ? THREE.NoBlending : THREE.NormalBlending;

    this.quad.material = this.strokeMaterial;
    renderer.setRenderTarget(previousTarget);
    renderer.autoClear = false;
    // lines on transparency have to start from an empty frame, or they land on
    // top of the shaded render that is still sitting in the buffer
    if (onlyLines && transparent) renderer.clear(true, false, false);
    this.quad.render(renderer);
    renderer.autoClear = autoClear;
  }
}
