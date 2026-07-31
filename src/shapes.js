import * as THREE from "three";

/**
 * The objects the sequence can be built from. Each reports its own half-extents
 * so the layout, the camera fit and the picking test all work off the real
 * shape rather than assuming a disc: spacing runs along local X, and picking
 * needs to know whether the silhouette is an ellipse or a rectangle.
 */

/** The dinner plate, measured from the loaded mesh. */
export function plateShape(source) {
  const geometry = source.clone();
  geometry.center();
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  return {
    name: "plate",
    geometry,
    radiusX: (box.max.x - box.min.x) / 2,
    radiusZ: (box.max.z - box.min.z) / 2,
    round: true,
  };
}

function roundedRect(width, depth, radius) {
  const shape = new THREE.Shape();
  const x = -width / 2;
  const y = -depth / 2;
  shape.moveTo(x + radius, y);
  shape.lineTo(x + width - radius, y);
  shape.quadraticCurveTo(x + width, y, x + width, y + radius);
  shape.lineTo(x + width, y + depth - radius);
  shape.quadraticCurveTo(x + width, y + depth, x + width - radius, y + depth);
  shape.lineTo(x + radius, y + depth);
  shape.quadraticCurveTo(x, y + depth, x, y + depth - radius);
  shape.lineTo(x, y + radius);
  shape.quadraticCurveTo(x, y, x + radius, y);
  return shape;
}

/**
 * A sheet of paper, in the same proportion as an A-series page. The corners are
 * barely rounded and the edge carries a small bevel — without one the rim is a
 * single hard line that catches no light, and a stack of them reads as a solid
 * block rather than separate sheets.
 */
export function sheetShape() {
  const width = 2.1;
  const depth = width * Math.SQRT2;
  const thickness = 0.05;

  const geometry = new THREE.ExtrudeGeometry(roundedRect(width, depth, 0.035), {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: 0.007,
    bevelSize: 0.007,
    bevelSegments: 2,
    curveSegments: 5,
  });
  // extrusion runs along +Z; lay it flat so the thickness is along Y
  geometry.rotateX(-Math.PI / 2);
  geometry.center();
  geometry.computeVertexNormals();

  return { name: "paper", geometry, radiusX: width / 2, radiusZ: depth / 2, round: false };
}
