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
 */
export class LinePass {
  constructor() {
    this.normalMaterial = new THREE.MeshNormalMaterial();

    const depthTexture = new THREE.DepthTexture(1, 1);
    depthTexture.type = THREE.UnsignedIntType;
    this.target = new THREE.WebGLRenderTarget(1, 1, {
      depthTexture,
      depthBuffer: true,
      stencilBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    });

    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        tNormal: { value: this.target.texture },
        tDepth: { value: depthTexture },
        texel: { value: new THREE.Vector2() },
        cameraNear: { value: 0.5 },
        cameraFar: { value: 400 },
        thickness: { value: 1 },
        depthSensitivity: { value: 1 },
        normalSensitivity: { value: 1 },
        lineColor: { value: new THREE.Color(0x11161a) },
        bgColor: { value: new THREE.Color(0xffffff) },
        drawBackground: { value: 0 },
        transparentBackground: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        #include <packing>

        uniform sampler2D tNormal;
        uniform sampler2D tDepth;
        uniform vec2 texel;
        uniform float cameraNear;
        uniform float cameraFar;
        uniform float thickness;
        uniform float depthSensitivity;
        uniform float normalSensitivity;
        uniform vec3 lineColor;
        uniform vec3 bgColor;
        uniform float drawBackground;
        uniform float transparentBackground;

        varying vec2 vUv;

        // distance from the camera in world units, not a 0..1 buffer value
        float viewDepth(vec2 uv) {
          float fragCoordZ = texture2D(tDepth, uv).x;
          return -perspectiveDepthToViewZ(fragCoordZ, cameraNear, cameraFar);
        }

        void main() {
          vec2 o = texel * thickness;

          float dc = viewDepth(vUv);
          float d1 = viewDepth(vUv + vec2(o.x, 0.0));
          float d2 = viewDepth(vUv - vec2(o.x, 0.0));
          float d3 = viewDepth(vUv + vec2(0.0, o.y));
          float d4 = viewDepth(vUv - vec2(0.0, o.y));

          vec3 nc = texture2D(tNormal, vUv).rgb * 2.0 - 1.0;

          /*
           * Both tests need a knee, not a slope. An edge is a discontinuity;
           * a smoothly curved surface has a depth gradient and a turning normal
           * at every pixel, and answering those in proportion paints the whole
           * object grey instead of drawing its edges.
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
          float depthEdge = smoothstep(depthKnee, depthKnee * 2.2, relative);
          vec3 n1 = texture2D(tNormal, vUv + vec2(o.x, 0.0)).rgb * 2.0 - 1.0;
          vec3 n2 = texture2D(tNormal, vUv - vec2(o.x, 0.0)).rgb * 2.0 - 1.0;
          vec3 n3 = texture2D(tNormal, vUv + vec2(0.0, o.y)).rgb * 2.0 - 1.0;
          vec3 n4 = texture2D(tNormal, vUv - vec2(0.0, o.y)).rgb * 2.0 - 1.0;

          float normalDiff =
            (1.0 - dot(nc, n1)) + (1.0 - dot(nc, n2)) +
            (1.0 - dot(nc, n3)) + (1.0 - dot(nc, n4));
          float creaseKnee = 0.5 / (1.0 + normalSensitivity * 8.0);
          float normalEdge = smoothstep(creaseKnee, creaseKnee * 2.5, normalDiff);

          // nothing was drawn here, so there is no surface to crease — but a
          // silhouette still has to be drawn just outside the object
          float covered = step(dc, cameraFar * 0.999);
          float edge = clamp(max(depthEdge, normalEdge * covered), 0.0, 1.0);

          if (drawBackground > 0.5 && transparentBackground < 0.5) {
            gl_FragColor = vec4(mix(bgColor, lineColor, edge), 1.0);
          } else {
            gl_FragColor = vec4(lineColor, edge);
          }
        }
      `,
    });

    this.quad = new FullScreenQuad(this.material);
  }

  setSize(width, height) {
    this.target.setSize(width, height);
    this.material.uniforms.texel.value.set(1 / width, 1 / height);
  }

  /**
   * @param {object} options
   *   `onlyLines` draws the background too, replacing whatever is on the canvas;
   *   otherwise the lines are laid over what is already there.
   */
  render(renderer, scene, camera, options) {
    const { onlyLines, transparent, thickness, depth, normal, lineColor, bgColor } = options;

    const background = scene.background;
    scene.background = null;
    scene.overrideMaterial = this.normalMaterial;

    const previousTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    renderer.clear(true, true, false);
    renderer.render(scene, camera);
    renderer.setRenderTarget(previousTarget);

    scene.overrideMaterial = null;
    scene.background = background;

    const u = this.material.uniforms;
    u.cameraNear.value = camera.near;
    u.cameraFar.value = camera.far;
    u.thickness.value = thickness;
    u.depthSensitivity.value = depth;
    u.normalSensitivity.value = normal;
    u.lineColor.value.set(lineColor);
    u.bgColor.value.set(bgColor);
    u.drawBackground.value = onlyLines ? 1 : 0;
    u.transparentBackground.value = transparent ? 1 : 0;

    // replacing the frame when it draws its own background, laid over it when not
    this.material.blending =
      onlyLines && !transparent ? THREE.NoBlending : THREE.NormalBlending;

    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    // lines on transparency have to start from an empty frame, or they land on
    // top of the shaded render that is still sitting in the buffer
    if (onlyLines && transparent) renderer.clear(true, false, false);
    this.quad.render(renderer);
    renderer.autoClear = autoClear;
  }
}
