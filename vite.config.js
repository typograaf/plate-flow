import { defineConfig } from "vite";

export default defineConfig({
  // Every asset URL relative, so a build runs from wherever it is served —
  // under a project path on Pages, or several directories deep on a raw file
  // host. Absolute paths from the domain root would miss in both.
  base: "./",

  /*
   * The build goes to `docs/` and is committed, because Pages serves a folder
   * out of the branch: there is no build step on the other end, so the built
   * files are the deployment.
   */
  build: {
    outDir: "docs",
    emptyOutDir: true,
  },
  // three-mesh-bvh spawns its BVH builder with `new Worker(new URL(...))`.
  // Pre-bundling rewrites those files into .vite/deps, where the worker URL no
  // longer resolves and the worker fails to construct — only in dev, which is
  // exactly where it is least likely to be noticed. Serving it from source
  // keeps the URL valid.
  optimizeDeps: {
    exclude: ["three-mesh-bvh", "three-gpu-pathtracer"],
  },
  worker: {
    format: "es",
  },
});
