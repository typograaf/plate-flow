import * as THREE from "three";

/**
 * The objects the sequence can be built from. Each reports its own half-extents
 * so the layout, the camera fit and the picking test all work off the real
 * shape rather than assuming a disc: spacing runs along local X, and picking
 * needs to know whether the silhouette is an ellipse or a rectangle.
 *
 * A shape carries a small pool of variants rather than one geometry. Identical
 * copies of anything organic read as a stamp repeated down the row, and paper
 * is the case where that shows most.
 */

/** The dinner plate, measured from the loaded mesh. */
export function plateShape(source) {
  const geometry = source.clone();
  geometry.center();
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  return {
    name: "plate",
    variants: [geometry],
    radiusX: (box.max.x - box.min.x) / 2,
    radiusZ: (box.max.z - box.min.z) / 2,
    round: true,
  };
}

/** Small deterministic PRNG, so a given sheet always curls the same way. */
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One sheet: a subdivided surface pushed into shape by a height function, then
 * given thickness by repeating it underneath and stitching the rim.
 *
 * The height function matters more than anything else here. Paper is a
 * developable surface — it bends in one direction at a time, because the fibres
 * do not stretch. Curve it in both at once and the eye reads rubber or thin
 * plastic immediately, which is what a term in both u and v was doing. So the
 * bend runs about one axis, its rate drifts slowly along the other so the sheet
 * is faintly conical rather than a clean cylinder, and the only cross-wise
 * movement is a small ripple near the free edges — cockle, which is what paper
 * does when it has absorbed and released moisture.
 */
function paperGeometry(width, depth, thickness, curl, seed, nx = 26, nz = 36) {
  const rand = seeded(seed);
  const acrossLength = rand() < 0.5; // which axis the sheet rolls about
  const bend = (0.55 + rand() * 0.75) * (rand() < 0.5 ? -1 : 1);
  const cone = (rand() * 2 - 1) * 0.45; // bend rate drifts along the other axis
  const skew = (rand() * 2 - 1) * 0.3; // one end lifts further than the other
  const cockle = 0.05 + rand() * 0.07;
  const phase = rand() * Math.PI * 2;
  const amplitude = curl * width * 0.17;

  // a hand-stacked pile is never flush: nudge and rotate each sheet a little
  const nudgeX = (rand() * 2 - 1) * width * 0.02;
  const nudgeZ = (rand() * 2 - 1) * depth * 0.02;
  const spin = (rand() * 2 - 1) * 0.03;

  const height = (u, v) => {
    const a = acrossLength ? v : u; // the axis it bends about
    const b = acrossLength ? u : v; // the axis that stays straight
    const rate = bend * (1 + cone * b);
    return (rate * (a * a - 0.333) + skew * a * a * a + cockle * Math.sin(b * 3.3 + phase) * b * b) * amplitude;
  };

  const cols = nx + 1;
  const rows = nz + 1;
  const perSide = cols * rows;
  const positions = [];
  const uvs = [];

  for (const side of [1, -1]) {
    for (let j = 0; j < rows; j++) {
      const tv = j / nz;
      const v = tv * 2 - 1;
      for (let i = 0; i < cols; i++) {
        const tu = i / nx;
        const u = tu * 2 - 1;
        positions.push(u * width * 0.5, height(u, v) + (side * thickness) / 2, v * depth * 0.5);
        uvs.push(tu, tv);
      }
    }
  }

  const indices = [];
  const at = (side, i, j) => side * perSide + j * cols + i;

  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      // top faces up, bottom faces down, so its winding is reversed
      indices.push(at(0, i, j), at(0, i, j + 1), at(0, i + 1, j + 1));
      indices.push(at(0, i, j), at(0, i + 1, j + 1), at(0, i + 1, j));
      indices.push(at(1, i, j), at(1, i + 1, j + 1), at(1, i, j + 1));
      indices.push(at(1, i, j), at(1, i + 1, j), at(1, i + 1, j + 1));
    }
  }

  // rim, walking the border and joining top to bottom
  const border = [];
  for (let i = 0; i < nx; i++) border.push([i, 0, i + 1, 0]);
  for (let j = 0; j < nz; j++) border.push([nx, j, nx, j + 1]);
  for (let i = nx; i > 0; i--) border.push([i, nz, i - 1, nz]);
  for (let j = nz; j > 0; j--) border.push([0, j, 0, j - 1]);

  for (const [i0, j0, i1, j1] of border) {
    const a = at(0, i0, j0);
    const b = at(0, i1, j1);
    const c = at(1, i1, j1);
    const d = at(1, i0, j0);
    indices.push(a, c, b);
    indices.push(a, d, c);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.rotateY(spin);
  geometry.translate(nudgeX, 0, nudgeZ);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  return geometry;
}

const PAPER_WIDTH = 2.1;
const PAPER_DEPTH = PAPER_WIDTH * Math.SQRT2;

/*
 * The sheet is A-series, so its width is 210mm and one world unit is 100mm.
 * Office paper is about a tenth of a millimetre, which is 0.001 units — thin
 * enough that the edge all but disappears, which is exactly how paper looks.
 * Anything an order of magnitude above that reads as card, and that is what the
 * earlier 0.007 was doing.
 */
const PAPER_THICKNESS = 0.0012;

/**
 * A pool of sheets, each curled differently, in A-series proportion.
 *
 * Thickness is baked in rather than applied as a Y scale on the mesh. Scaling Y
 * would squash the curl along with it, so a thinner sheet would also be a
 * flatter one — which is not how paper works.
 */
export function paperShape(curl = 0.5, thickness = 1, variants = 6) {
  const geometries = [];
  for (let i = 0; i < variants; i++) {
    geometries.push(
      paperGeometry(PAPER_WIDTH, PAPER_DEPTH, PAPER_THICKNESS * thickness, curl, 1013 + i * 7717)
    );
  }
  return {
    name: "paper",
    variants: geometries,
    radiusX: PAPER_WIDTH / 2,
    radiusZ: PAPER_DEPTH / 2,
    round: false,
  };
}
