import { defineConfig } from "tsup";

export default defineConfig({
  // Every React-facing module needs to be a client module under the Next.js App Router / RSC.
  // esbuild drops module-level directives when bundling, so the directive is re-added here.
  banner: {
    js: '"use client";',
  },

  bundle: true,

  clean: true,

  dts: {
    resolve: true,
  },
  entry: {
    index: "src/index.ts",
  },

  external: [
    "@upflowi/core",
    "react",
  ],

  format: [
    "esm",
    "cjs",
  ],

  minify: false,

  outDir: "dist",

  outExtension({ format }) {
    return {
      js: format === "esm" ? ".mjs" : ".cjs",
    };
  },

  platform: "browser",

  skipNodeModulesBundle: true,

  sourcemap: true,

  splitting: false,

  target: "es2022",

  // Rollup-based tree shaking strips module-level directives such as the "use client" banner;
  // esbuild's own dead-code elimination still applies.
  treeshake: false,
});
