import { defineConfig } from "vite";

export default defineConfig({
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
