// Bundles src/main.ts into main.js, the file Obsidian loads. `node esbuild.config.mjs` watches
// and rebuilds with an inline source map; with `production` it builds once, minified.
import { builtinModules } from "node:module";
import process from "node:process";

import esbuild from "esbuild";

const production = process.argv[2] === "production";

const context = await esbuild.context({
  banner: {
    js: "/* Neon Teamspace for Obsidian. Built from https://github.com/lein3000zzz/neon-teamspace-obsidian-plugin */",
  },
  entryPoints: ["src/main.ts"],
  bundle: true,
  // What Obsidian provides at run time, and Node's modules, which only the desktop app has.
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    ...builtinModules,
    ...builtinModules.map((name) => `node:${name}`),
  ],
  format: "cjs",
  target: "es2022",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
  minify: production,
});

if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
