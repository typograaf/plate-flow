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

const MAX_RADIUS = 12; // in pixels; the shader loops are bounded at compile time
const MAX_SUM = 16;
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
    this.sumTarget = buffer(THREE.NearestFilter);
    this.filteredTarget = buffer(THREE.NearestFilter);
    // the last pass reads this at a lower resolution than it was written, and a
    // distance field is the one thing that survives that gracefully
    this.distTarget = buffer(THREE.NearestFilter);
    this.dilateTarget = buffer(THREE.NearestFilter);
    this.finalTarget = buffer(THREE.LinearFilter);
    this.scale = 1;

    // readPixels is only guaranteed for RGBA8, so the mask is copied into one
    // before it comes back to the CPU
    this.readTarget = new THREE.WebGLRenderTarget(1, 1, {
      depthBuffer: false,
      stencilBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    });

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
           * The second difference, not the first. A flat surface seen at a
           * grazing angle has a large depth gradient and no edge anywhere on
           * it, so testing the gradient marks it as edge along its whole
           * length — which is where most of the speckle came from. The second
           * difference cancels any constant slope, at any angle, and answers
           * only to the break in the surface. Curvature leaves a small
           * residue, which the knee below absorbs.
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
     * every edge that sits near it — which is what was left of the speckle:
     * runs of dots where the detector kept changing its mind. Two things fix
     * that. The strength is averaged over its neighbours first, so the decision
     * is made on a coherent value rather than a noisy one. And it is taken with
     * hysteresis, the way an edge detector normally would: clearly-an-edge
     * pixels are kept outright, marginal ones only where they touch a clear
     * one. Marginal pixels sitting on their own — which is all an isolated dot
     * ever is — are dropped, while marginal runs along a real edge are kept and
     * joined up.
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
     * 3. drop anything too short to be a line.
     *
     * A proper answer would label connected components and measure them, which
     * is not cheap on a GPU. But how much mask there is *near* a pixel says
     * nearly the same thing: a long line crossing a window fills a whole
     * diameter of it, while a fragment only ever contributes its own length. So
     * the mask is summed over a window and thresholded, in two separable
     * passes.
     *
     * This is what stops the flicker. Near-tangent surfaces sit right at the
     * detector's threshold, and while anything moves they cross it back and
     * forth, appearing as specks that blink in and out. Being marginal, they
     * are also short — so a length floor removes them, and what is left is
     * only ever the lines that were solidly there.
     */
    this.sumMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tMask: { value: this.maskTarget.texture },
        texel: { value: new THREE.Vector2() },
        radius: { value: 1 },
        vertical: { value: 0 },
      },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        uniform sampler2D tMask;
        uniform vec2 texel;
        uniform float radius;
        uniform float vertical;
        varying vec2 vUv;

        void main() {
          float total = 0.0;
          for (int i = -${MAX_SUM}; i <= ${MAX_SUM}; i++) {
            float fi = float(i);
            if (abs(fi) > radius) continue;
            vec2 offset = vertical > 0.5
              ? vec2(0.0, fi * texel.y)
              : vec2(fi * texel.x, 0.0);
            total += texture2D(tMask, vUv + offset).r;
          }
          gl_FragColor = vec4(total, 0.0, 0.0, 1.0);
        }
      `,
    });

    this.filterMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tMask: { value: this.maskTarget.texture },
        tSum: { value: this.sumTarget.texture },
        texel: { value: new THREE.Vector2() },
        radius: { value: 1 },
      },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        uniform sampler2D tMask;
        uniform sampler2D tSum;
        uniform vec2 texel;
        uniform float radius;
        varying vec2 vUv;

        void main() {
          if (texture2D(tMask, vUv).r < 0.5) {
            gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
            return;
          }

          float total = 0.0;
          for (int i = -${MAX_SUM}; i <= ${MAX_SUM}; i++) {
            float fi = float(i);
            if (abs(fi) > radius) continue;
            total += texture2D(tSum, vUv + vec2(0.0, fi * texel.y)).r;
          }

          /*
           * The mask is not one pixel wide — smoothing and hysteresis leave it
           * two or three — so a raw count of marked pixels measures thickness
           * as much as length. Estimating the local thickness and asking for a
           * proportion of what a full-length line of that thickness would give
           * cancels it out, and leaves a test that is about length alone.
           */
          float local = 0.0;
          for (int y = -2; y <= 2; y++) {
            for (int x = -2; x <= 2; x++) {
              local += texture2D(tMask, vUv + vec2(float(x) * texel.x, float(y) * texel.y)).r;
            }
          }
          float thickness = max(local / 5.0, 0.5);
          float expected = (2.0 * radius + 1.0) * thickness;

          gl_FragColor = vec4(total >= 0.8 * expected ? 1.0 : 0.0, 0.0, 0.0, 1.0);
        }
      `,
    });

    /* 4. least squared distance to a marked pixel, along the row */
    this.rowMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tMask: { value: this.maskTarget.texture },
        texel: { value: new THREE.Vector2() },
        radius: { value: 1 },
        invert: { value: 0 },
      },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        uniform sampler2D tMask;
        uniform vec2 texel;
        uniform float radius;
        uniform float invert;
        varying vec2 vUv;

        void main() {
          float best = ${NO_EDGE}.0;
          for (int i = -${MAX_RADIUS}; i <= ${MAX_RADIUS}; i++) {
            float fi = float(i);
            if (abs(fi) > radius) continue;
            float m = texture2D(tMask, vUv + vec2(fi * texel.x, 0.0)).r;
            bool set = invert > 0.5 ? m < 0.5 : m > 0.5;
            if (set) best = min(best, fi * fi);
          }
          gl_FragColor = vec4(best, 0.0, 0.0, 1.0);
        }
      `,
    });

    /*
     * The column half of a distance transform, thresholded back to a mask.
     * Used to dilate: every pixel within `limit` of a marked one is marked.
     */
    this.columnMaskMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tRows: { value: this.distTarget.texture },
        texel: { value: new THREE.Vector2() },
        radius: { value: 1 },
        limit: { value: 1 },
      },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        uniform sampler2D tRows;
        uniform vec2 texel;
        uniform float radius;
        uniform float limit;
        varying vec2 vUv;

        void main() {
          float best = ${NO_EDGE}.0;
          for (int i = -${MAX_RADIUS}; i <= ${MAX_RADIUS}; i++) {
            float fi = float(i);
            if (abs(fi) > radius) continue;
            float row = texture2D(tRows, vUv + vec2(0.0, fi * texel.y)).r;
            best = min(best, row + fi * fi);
          }
          gl_FragColor = vec4(sqrt(best) <= limit ? 1.0 : 0.0, 0.0, 0.0, 1.0);
        }
      `,
    });

    /* 4. add the column, turn distance into a stroke, and composite */
    this.strokeMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tRows: { value: this.finalTarget.texture },
        texel: { value: new THREE.Vector2() },
        radius: { value: 1 },
        erode: { value: 0.5 },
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
        uniform float erode;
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

          /*
           * This measures how far inside the dilated set each pixel sits, so
           * thresholding it erodes that set back down. Dilating by the stroke
           * half-width plus a margin and then eroding the margin away is a
           * closing: it bridges the gaps in a broken run without widening the
           * stroke, which is what the run of dots along an edge needs, while
           * pixel-wide detail survives because it was never eroded past.
           */
          float inside = sqrt(best);
          float coverage = smoothstep(erode - 0.5, erode + 0.5, inside);

          if (drawBackground > 0.5 && transparentBackground < 0.5) {
            gl_FragColor = vec4(mix(bgColor, lineColor, coverage), 1.0);
          } else {
            gl_FragColor = vec4(lineColor, coverage);
          }
        }
      `,
    });

    this.copyMaterial = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: { tMap: { value: null } },
      vertexShader: screenVertex,
      fragmentShader: /* glsl */ `
        uniform sampler2D tMap;
        varying vec2 vUv;
        void main() {
          float v = texture2D(tMap, vUv).r;
          gl_FragColor = vec4(vec3(v), 1.0);
        }
      `,
    });

    this.quad = new FullScreenQuad(this.edgeMaterial);
  }

  /**
   * The mask on its own, as bytes, for tracing to paths. This is the one-pixel
   * skeleton before it is grown into a stroke — which is exactly what a vector
   * wants, since the stroke width belongs to the path rather than the pixels.
   */
  readMask(renderer, scene, camera, options) {
    this.buildMask(renderer, scene, camera, options);

    const width = this.filteredTarget.width;
    const height = this.filteredTarget.height;
    this.readTarget.setSize(width, height);
    this.copyMaterial.uniforms.tMap.value = this.filteredTarget.texture;
    this.quad.material = this.copyMaterial;
    renderer.setRenderTarget(this.readTarget);
    this.quad.render(renderer);

    const raw = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(this.readTarget, 0, 0, width, height, raw);
    renderer.setRenderTarget(null);

    // readPixels starts at the bottom left; images start at the top left
    const pixels = new Uint8Array(raw.length);
    const stride = width * 4;
    for (let y = 0; y < height; y++) {
      pixels.set(raw.subarray((height - 1 - y) * stride, (height - y) * stride), y * stride);
    }
    return { pixels, width, height };
  }

  /**
   * `scale` supersamples the line pass. The threshold that turns a strength
   * into a mask is a hard decision, so at one sample per pixel it alternates
   * on and off along any edge that sits near it — which is what makes the
   * strokes look broken and speckled rather than drawn. Deciding it on a finer
   * grid and reading the distance field back bilinearly fixes it at the cause.
   */
  setSize(width, height, scale = 1) {
    this.scale = scale;
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    this.normalTarget.setSize(w, h);
    this.strengthTarget.setSize(w, h);
    this.maskTarget.setSize(w, h);
    this.sumTarget.setSize(w, h);
    this.filteredTarget.setSize(w, h);
    this.distTarget.setSize(w, h);
    this.dilateTarget.setSize(w, h);
    this.finalTarget.setSize(w, h);
    const texel = new THREE.Vector2(1 / w, 1 / h);
    this.edgeMaterial.uniforms.texel.value.copy(texel);
    this.maskMaterial.uniforms.texel.value.copy(texel);
    this.sumMaterial.uniforms.texel.value.copy(texel);
    this.filterMaterial.uniforms.texel.value.copy(texel);
    this.rowMaterial.uniforms.texel.value.copy(texel);
    this.columnMaskMaterial.uniforms.texel.value.copy(texel);
    this.strokeMaterial.uniforms.texel.value.copy(texel);
    this.strokeMaterial.uniforms.scale.value = scale;
  }

  /**
   * The front half of the pipeline: normals and depth, edge strength, and the
   * thresholded mask. Shared, because tracing to paths wants to stop here.
   */
  buildMask(renderer, scene, camera, options) {
    const { depth, normal, minLength = 0 } = options;

    const background = scene.background;
    scene.background = null;
    scene.overrideMaterial = this.normalMaterial;

    renderer.setRenderTarget(this.normalTarget);
    renderer.clear(true, true, false);
    renderer.render(scene, camera);

    scene.overrideMaterial = null;
    scene.background = background;

    const edge = this.edgeMaterial.uniforms;
    edge.cameraNear.value = camera.near;
    edge.cameraFar.value = camera.far;
    edge.depthSensitivity.value = depth;
    edge.normalSensitivity.value = normal;
    this.quad.material = this.edgeMaterial;
    renderer.setRenderTarget(this.strengthTarget);
    this.quad.render(renderer);

    this.quad.material = this.maskMaterial;
    renderer.setRenderTarget(this.maskTarget);
    this.quad.render(renderer);

    const reach = Math.min(Math.max(Math.ceil((minLength * this.scale) / 2), 1), MAX_SUM);
    if (minLength > 0.5) {
      this.sumMaterial.uniforms.radius.value = reach;
      this.sumMaterial.uniforms.vertical.value = 0;
      this.quad.material = this.sumMaterial;
      renderer.setRenderTarget(this.sumTarget);
      this.quad.render(renderer);

      this.filterMaterial.uniforms.radius.value = reach;
      this.quad.material = this.filterMaterial;
      renderer.setRenderTarget(this.filteredTarget);
      this.quad.render(renderer);
    } else {
      // nothing to drop: copy the mask straight through
      this.copyMaterial.uniforms.tMap.value = this.maskTarget.texture;
      this.quad.material = this.copyMaterial;
      renderer.setRenderTarget(this.filteredTarget);
      this.quad.render(renderer);
    }
  }

  /**
   * @param {object} options
   *   `onlyLines` draws the background too, replacing whatever is on the canvas;
   *   otherwise the lines are laid over what is already there.
   */
  render(renderer, scene, camera, options) {
    const { onlyLines, transparent, width, lineColor, bgColor } = options;

    const previousTarget = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;

    this.buildMask(renderer, scene, camera, options);

    /*
     * Widths and gaps are measured in the pass's own pixels. The mask is
     * dilated by the stroke half-width plus a bridging margin, then eroded by
     * the margin: gaps shorter than twice it close up, and the stroke comes out
     * the width that was asked for.
     */
    const halfWidth = (Math.max(width, 0.1) / 2) * this.scale;
    const bridge = 2.5 * this.scale;
    const grow = halfWidth + bridge;
    const radius = Math.min(Math.ceil(grow + 1), MAX_RADIUS);

    // grow the mask by the stroke width plus the bridging margin
    this.rowMaterial.uniforms.tMask.value = this.filteredTarget.texture;
    this.rowMaterial.uniforms.radius.value = radius;
    this.rowMaterial.uniforms.invert.value = 0;
    this.quad.material = this.rowMaterial;
    renderer.setRenderTarget(this.distTarget);
    this.quad.render(renderer);

    this.columnMaskMaterial.uniforms.radius.value = radius;
    this.columnMaskMaterial.uniforms.limit.value = grow;
    this.quad.material = this.columnMaskMaterial;
    renderer.setRenderTarget(this.dilateTarget);
    this.quad.render(renderer);

    // distance to the outside of that grown set, so it can be eroded back
    this.rowMaterial.uniforms.tMask.value = this.dilateTarget.texture;
    this.rowMaterial.uniforms.invert.value = 1;
    this.quad.material = this.rowMaterial;
    renderer.setRenderTarget(this.finalTarget);
    this.quad.render(renderer);

    // erode by the margin, into a stroke, onto the canvas
    const stroke = this.strokeMaterial.uniforms;
    stroke.radius.value = radius;
    stroke.erode.value = bridge;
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
