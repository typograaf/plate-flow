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
 * A flat extruded rectangle was the first attempt and it reads as a slab —
 * paper is legible precisely because it is never flat. What sells it is that
 * the deflection is low-frequency and largest at the corners, which is how an
 * unweighted sheet actually sits.
 */
function paperGeometry(width, depth, thickness, curl, seed, nx = 24, nz = 34) {
  const rand = seeded(seed);
  const phase = rand() * Math.PI * 2;
  const twist = rand() * Math.PI * 2;
  const lean = rand();
  const corner = rand() * 2 - 1;
  const amplitude = curl * width * 0.16;

  const height = (u, v) => {
    // a shallow cylindrical curl, rolled towards one axis or the other
    let y = lean * 0.5 * (v * v - 0.33) + (1 - lean) * 0.5 * (u * u - 0.33);
    // opposite corners lift, which is what a dropped sheet does
    y += 0.5 * corner * u * v;
    // and a slow undulation so no two sheets sit the same
    y += 0.22 * Math.sin(u * 2.1 + phase) * Math.cos(v * 1.7 + twist);
    return y * amplitude;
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
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  return geometry;
}

const PAPER_WIDTH = 2.1;
const PAPER_DEPTH = PAPER_WIDTH * Math.SQRT2;

/** A pool of sheets, each curled differently, in A-series proportion. */
export function paperShape(curl = 0.5, variants = 6) {
  const geometries = [];
  for (let i = 0; i < variants; i++) {
    geometries.push(paperGeometry(PAPER_WIDTH, PAPER_DEPTH, 0.018, curl, 1013 + i * 7717));
  }
  return {
    name: "paper",
    variants: geometries,
    radiusX: PAPER_WIDTH / 2,
    radiusZ: PAPER_DEPTH / 2,
    round: false,
  };
}
