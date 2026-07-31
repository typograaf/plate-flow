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

export function buildPlateMaterial(color = "#cf5325") {
  const surface = makeSurfaceTexture();

  return new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(color),
    roughness: 0.48,
    roughnessMap: surface,
    metalness: 0,
    // a thin satin coat rather than a glassy one: the reference reads as
    // finished clay, so highlights are broad and soft, never mirror-like
    clearcoat: 0.35,
    clearcoatRoughness: 0.32,
    // warm sheen at grazing angles, which is what lifts the plate edges
    sheen: 0.4,
    sheenRoughness: 0.5,
    sheenColor: new THREE.Color("#ffb489"),
    envMapIntensity: 1.0,
    side: THREE.FrontSide,
  });
}
