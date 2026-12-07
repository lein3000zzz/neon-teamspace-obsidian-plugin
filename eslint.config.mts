import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import globals from "globals";

export default defineConfig([
  // The bundle, and the build script, which runs on Node and is not in a tsconfig.
  globalIgnores(["node_modules", "coverage", "main.js", "esbuild.config.mjs"]),
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["manifest.json"],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  // The tests and scripts run on Node, outside Obsidian.
  {
    files: ["test/**/*.ts", "scripts/**/*.ts", "vitest.config.ts", "eslint.config.mts"],
    languageOptions: {
      globals: globals.node,
    },
  },
]);
