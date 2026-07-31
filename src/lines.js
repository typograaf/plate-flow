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
 * The chain is: strength, decision, bridge, stroke.
 *
 * The detector answers with a strength, not a stroke, and drawing that directly
 * gives lines that fade in and out and taper away wherever the signal weakens.
 * So it is thresholded to a hard one-pixel mask, and the mask is grown to the
 * stroke width afterwards. Growing a mask by a disc is what makes every stroke
 * the same width regardless of how strong its edge was, and it rounds the ends
 * and corners for nothing, because the end of a dilated line is a half-disc.
 *
 * The growth is a Euclidean distance transform, which is separable: the least
 * dx² + dy² over a square window is the least dy² added to the least dx² of
 * each row. Two cheap one-dimensional passes rather than a quadratic one, and
 * exact rather than an approximation to a disc.
 */

const MAX_RADIUS = 12; // in pixels; the shader loops are bounded at compile time
const MAX_BRIDGE = 10;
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

    const buffer = (filter) =>
      new THREE.WebGLRenderTarget(1, 1, {
        depthBuffer: false,
        stencilBuffer: false,
        format: THREE.RedFormat,
        type: THREE.HalfFloatType,
        minFilter: filter,
        magFilter: filter,
      });
    this.strengthTarget = buffer(THREE.NearestFilter);
    this.maskTarget = buffer(THREE.NearestFilter);
    this.bridgedTarget = buffer(THREE.NearestFilter);
    // the stroke pass reads this at a lower resolution than it was written, and
    // a distance field is the one thing that survives that gracefully
    this.distTarget = buffer(THREE.LinearFilter);
    this.scale = 1;

    const screenVertex = /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `;

    /* 1. find the edges, and answer how strongly rather than yes or no */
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
           * The second difference, not the first. A flat surface seen at a
           * grazing angle has a large depth gradient and no edge anywhere on
           * it, so testing the gradient marks it along its whole length. The
           * second difference cancels any constant slope, at any angle, and
           * answers only to the break in the surface. Curvature leaves a small
           * residue, which the threshold absorbs.
           */
          float depthDiff = abs(d1 + d2 - 2.0 * dc) + abs(d3 + d4 - 2.0 * dc);
          float relative = depthDiff / max(dc, 0.0005);
          float depthKnee = 0.02 / (1.0 + depthSensitivity * 10.0);

          vec3 n1 = texture2D(tNormal, vUv + vec2(o.x, 0.0)).rgb * 2.0 - 1.0;
          vec3 n2 = texture2D(tNormal, vUv - vec2(o.x, 0.0)).rgb * 2.0 - 1.0;
          vec3 n3 = texture2D(tNormal, vUv + vec2(0.0, o.y)).rgb * 2.0 - 1.0;
          vec3 n4 = texture2D(tNormal, vUv - vec2(0.0, o.y)).rgb * 2.0 - 1.0;

          float normalDiff =
            (1.0 - dot(nc, n1)) + (1.0 - dot(nc, n2)) +
            (1.0 - dot(nc, n3)) + (1.0 - dot(nc, n4));
          float creaseKnee = 0.5 / (1.0 + normalSensitivity * 8.0);

          float covered = step(dc, cameraFar * 0.999);

          // normalised so that 1.0 is exactly at the threshold, whichever test
          // produced it — the decision itself is made in the next pass
          float strength = max(relative / depthKnee, (normalDiff / creaseKnee) * covered);
          gl_FragColor = vec4(strength, 0.0, 0.0, 1.0);
        }
      `,
    });

    /*
     * 2. the decision.
     *
     * A hard threshold on a signal that varies pixel to pixel dithers along
     * every edge that sits near it: runs of dots where the detector keeps
     * changing its mind. The strength is averaged over its neighbours first, so
     * the decision is made on a coherent value, and it is taken with hysteresis
     * the way an edge detector normally would — clearly-an-edge pixels kept
     * outright, marginal ones only where they touch a clear one. A marginal
     * pixel on its own, which is all an isolated dot ever is, goes.
     */
    this.maskMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tStrength: { value: this.strengthTarget.texture },
        texel: { value: new THREE.Vector2() },
      },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        uniform sampler2D tStrength;
        uniform vec2 texel;
        varying vec2 vUv;

        void main() {
          float sum = 0.0;
          float strongest = 0.0;
          for (int y = -1; y <= 1; y++) {
            for (int x = -1; x <= 1; x++) {
              vec2 uv = vUv + vec2(float(x) * texel.x, float(y) * texel.y);
              float s = texture2D(tStrength, uv).r;
              sum += s;
              if (x != 0 || y != 0) strongest = max(strongest, s);
            }
          }

          float smoothed = sum / 9.0;
          bool strong = smoothed > 1.0;
          bool marginal = smoothed > 0.45 && strongest > 1.0;

          gl_FragColor = vec4(strong || marginal ? 1.0 : 0.0, 0.0, 0.0, 1.0);
        }
      `,
    });

    /*
     * 3. bridge the gaps, along the line and only along the line.
     *
     * Where two surfaces meet at a shallow angle the edge between them can be
     * thinner than a pixel, and the mask comes out as a dotted run. Growing the
     * mask and shrinking it back closes those gaps, but it cannot tell a gap
     * along one line from the space between two lines, so it also welds close
     * neighbours into a blob.
     *
     * The direction of the line is recoverable: the strength field has a ridge
     * along it, so the ridge runs perpendicular to the field's gradient. A gap
     * is filled only when there is mask on *both* sides along that direction,
     * which is true within a broken line and false between two parallel ones —
     * looking along the gap between two lines never reaches either of them.
     */
    this.bridgeMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tMask: { value: this.maskTarget.texture },
        tStrength: { value: this.strengthTarget.texture },
        texel: { value: new THREE.Vector2() },
        bridge: { value: 3 },
      },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        uniform sampler2D tMask;
        uniform sampler2D tStrength;
        uniform vec2 texel;
        uniform float bridge;

        varying vec2 vUv;

        float strengthAt(vec2 offset) {
          return texture2D(tStrength, vUv + offset * texel).r;
        }

        bool reaches(vec2 dir) {
          for (int i = 1; i <= ${MAX_BRIDGE}; i++) {
            float fi = float(i);
            if (fi > bridge) break;
            if (texture2D(tMask, vUv + dir * fi * texel).r > 0.5) return true;
          }
          return false;
        }

        void main() {
          if (texture2D(tMask, vUv).r > 0.5) {
            gl_FragColor = vec4(1.0, 0.0, 0.0, 1.0);
            return;
          }

          // Sobel on the strength field: its gradient points across the line
          float s00 = strengthAt(vec2(-1.0, -1.0));
          float s10 = strengthAt(vec2(0.0, -1.0));
          float s20 = strengthAt(vec2(1.0, -1.0));
          float s01 = strengthAt(vec2(-1.0, 0.0));
          float s21 = strengthAt(vec2(1.0, 0.0));
          float s02 = strengthAt(vec2(-1.0, 1.0));
          float s12 = strengthAt(vec2(0.0, 1.0));
          float s22 = strengthAt(vec2(1.0, 1.0));

          float gx = (s20 + 2.0 * s21 + s22) - (s00 + 2.0 * s01 + s02);
          float gy = (s02 + 2.0 * s12 + s22) - (s00 + 2.0 * s10 + s20);

          vec2 gradient = vec2(gx, gy);
          if (length(gradient) < 1e-4) {
            gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
            return;
          }

          vec2 along = normalize(vec2(-gradient.y, gradient.x));
          bool joined = reaches(along) && reaches(-along);
          gl_FragColor = vec4(joined ? 1.0 : 0.0, 0.0, 0.0, 1.0);
        }
      `,
    });

    /* 4. least squared distance to a marked pixel, along the row */
    this.rowMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tMask: { value: this.bridgedTarget.texture },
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

    /* 5. add the column, turn distance into a stroke, and composite */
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
        scale: { value: 1 },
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
        uniform float scale;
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

          // one pixel of falloff at the edge of the stroke and no taper along
          // it: every point within halfWidth of a marked pixel is solid ink.
          // the field was built at a multiple of this resolution, so its
          // distances are in those finer pixels
          float distance = sqrt(best) / scale;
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

  /**
   * `scale` supersamples the line pass. The threshold that turns a strength
   * into a mask is a hard decision, so at one sample per pixel it alternates
   * on and off along any edge that sits near it — which is what makes strokes
   * look broken and pixelated. Deciding it on a finer grid and reading the
   * distance field back bilinearly fixes that at the cause.
   */
  setSize(width, height, scale = 1) {
    this.scale = scale;
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    this.normalTarget.setSize(w, h);
    this.strengthTarget.setSize(w, h);
    this.maskTarget.setSize(w, h);
    this.bridgedTarget.setSize(w, h);
    this.distTarget.setSize(w, h);

    const texel = new THREE.Vector2(1 / w, 1 / h);
    this.edgeMaterial.uniforms.texel.value.copy(texel);
    this.maskMaterial.uniforms.texel.value.copy(texel);
    this.bridgeMaterial.uniforms.texel.value.copy(texel);
    this.rowMaterial.uniforms.texel.value.copy(texel);
    this.strokeMaterial.uniforms.texel.value.copy(texel);
    this.strokeMaterial.uniforms.scale.value = scale;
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
    const radius = Math.min(Math.ceil(halfWidth * this.scale + 1), MAX_RADIUS);

    // 1. edge strength
    const edge = this.edgeMaterial.uniforms;
    edge.cameraNear.value = camera.near;
    edge.cameraFar.value = camera.far;
    edge.depthSensitivity.value = depth;
    edge.normalSensitivity.value = normal;
    this.quad.material = this.edgeMaterial;
    renderer.setRenderTarget(this.strengthTarget);
    this.quad.render(renderer);

    // 2. smoothed, then thresholded with hysteresis
    this.quad.material = this.maskMaterial;
    renderer.setRenderTarget(this.maskTarget);
    this.quad.render(renderer);

    // 3. join up gaps that lie along a line
    this.bridgeMaterial.uniforms.bridge.value = Math.min(3 * this.scale, MAX_BRIDGE);
    this.quad.material = this.bridgeMaterial;
    renderer.setRenderTarget(this.bridgedTarget);
    this.quad.render(renderer);

    // 4. distance along each row
    this.rowMaterial.uniforms.radius.value = radius;
    this.quad.material = this.rowMaterial;
    renderer.setRenderTarget(this.distTarget);
    this.quad.render(renderer);

    // 5. add the column, into a stroke, onto the canvas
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
