import * as THREE from "three";

/**
 * Surface detail map. The reference plates are cast, not polished — fine
 * scratches and a faint mottle over an otherwise even satin. Used as a
 * roughness map, so a darker pixel is a slightly shinier patch.
 */
function makeSurfaceTexture() {
  const size = 1024;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d");

  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, size, size);

  // broad mottle so the sheen drifts across the face
  for (let i = 0; i < 80; i++) {
    const x = Math.random() * size;
    const y = Math.random() * size;
    const r = 70 + Math.random() * 200;
    const rg = g.createRadialGradient(x, y, 0, x, y, r);
    const v = 214 + Math.random() * 34;
    rg.addColorStop(0, `rgba(${v},${v},${v},0.4)`);
    rg.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = rg;
    g.fillRect(x - r, y - r, r * 2, r * 2);
  }

  // fine scratches, mostly following one direction as tooling marks do
  g.lineCap = "round";
  for (let i = 0; i < 900; i++) {
    const x = Math.random() * size;
    const y = Math.random() * size;
    const angle = (Math.random() - 0.5) * 0.7 + (Math.random() < 0.15 ? Math.PI / 2 : 0);
    const len = 12 + Math.random() * 90;
    const v = Math.floor(170 + Math.random() * 60);
    g.strokeStyle = `rgba(${v},${v},${v},${0.16 + Math.random() * 0.3})`;
    g.lineWidth = 0.5 + Math.random() * 1.1;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + Math.cos(angle) * len, y + Math.sin(angle) * len);
    g.stroke();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1.6, 1.6);
  tex.anisotropy = 8;
  return tex;
}

/**
 * Glazed white porcelain: bright diffuse under a thin satin coat. White is the
 * hardest case for a rasteriser — nearly all of what you see on a white object
 * in a real studio is light that bounced off its neighbours — so this is the
 * material that gains the most from the path-traced pass.
 */
export function buildPlateMaterial(color = "#f2f0ec", roughness = 0.3) {
  const surface = makeSurfaceTexture();

  // No clearcoat, deliberately. It is the obvious way to get a glaze, but
  // three-gpu-pathtracer shades a clearcoated surface black, and a material
  // that renders differently in the two passes is worse than a slightly
  // simpler one — the glaze comes from low roughness and sheen instead.
  return new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(color),
    roughness,
    roughnessMap: surface,
    metalness: 0,
    ior: 1.5,
    specularIntensity: 1,
    sheen: 0.3,
    sheenRoughness: 0.55,
    sheenColor: new THREE.Color("#fff0e2"),
    envMapIntensity: 1.0,
    side: THREE.FrontSide,
  });
}
