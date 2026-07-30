import * as THREE from "three";

/**
 * Speckle map. The reference plates read as a cast resin with fine glitter
 * suspended in it, so this drives roughness (a speck is a shinier pinpoint)
 * and repeats under the clearcoat.
 */
function makeSpeckleTexture() {
  const size = 1024;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const g = c.getContext("2d");

  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, size, size);

  // broad tonal drift so the surface is not uniformly polished
  for (let i = 0; i < 70; i++) {
    const x = Math.random() * size;
    const y = Math.random() * size;
    const r = 60 + Math.random() * 180;
    const rg = g.createRadialGradient(x, y, 0, x, y, r);
    const v = 215 + Math.random() * 30;
    rg.addColorStop(0, `rgba(${v},${v},${v},0.45)`);
    rg.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = rg;
    g.fillRect(x - r, y - r, r * 2, r * 2);
  }

  // the glitter itself — light enough to read as sparkle, not dirt
  for (let i = 0; i < 3400; i++) {
    const x = Math.random() * size;
    const y = Math.random() * size;
    const r = 0.5 + Math.random() * 1.6;
    const v = Math.floor(120 + Math.random() * 90);
    g.fillStyle = `rgba(${v},${v},${v},${0.35 + Math.random() * 0.45})`;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 2);
  tex.anisotropy = 4;
  return tex;
}

export function buildPlateMaterial(color = "#e8384c") {
  const speckle = makeSpeckleTexture();

  return new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(color),
    roughness: 0.34,
    roughnessMap: speckle,
    metalness: 0.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.07,
    clearcoatRoughnessMap: speckle,
    // just enough transmission for thin rims to glow from within
    transmission: 0.16,
    thickness: 0.9,
    ior: 1.5,
    attenuationColor: new THREE.Color("#ff4f63"),
    attenuationDistance: 0.7,
    envMapIntensity: 1.2,
    side: THREE.FrontSide,
  });
}
