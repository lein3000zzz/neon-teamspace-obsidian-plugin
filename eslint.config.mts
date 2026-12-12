import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import globals from "globals";

export default defineConfig([
  // The bundles, and the build script, which runs on Node and is not in a tsconfig.
  globalIgnores([
    "node_modules",
    "coverage",
    "main.js",
    "test/e2e/plugins/*/main.js",
    "esbuild.config.mjs",
  ]),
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
  // The settings tab draws itself in display(), which Obsidian before 1.13 needs: the plugin
  // supports versions from 1.8.7, where declarative settings do not exist yet.
  {
    files: ["src/settings-tab.ts"],
    rules: { "obsidianmd/settings-tab/prefer-setting-definitions": "off" },
  },
  // The tests and scripts run on Node, outside Obsidian.
  {
    files: ["test/**/*.ts", "scripts/**/*.ts", "vitest.config.ts", "eslint.config.mts"],
    languageOptions: {
      globals: globals.node,
    },
  },
]);
