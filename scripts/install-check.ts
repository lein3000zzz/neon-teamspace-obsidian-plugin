/**
 * Installs the built plugin into a vault folder the way a person does by hand, and checks it
 * without opening Obsidian: the release files are in `.obsidian/plugins/neon-teamspace/`, the
 * manifest names that folder and the version package.json has, and main.js loads as Obsidian
 * loads it, a CommonJS module with nothing but `obsidian` to require, whose default export is
 * the plugin class.
 *
 *   bun scripts/install-check.ts [vault folder]
 *
 * Without a folder it uses a throwaway one, removed afterwards.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileFunction } from "node:vm";

/** The files a release of the plugin is made of; styles.css is optional. */
export const RELEASE_FILES = ["main.js", "manifest.json", "styles.css"] as const;

/** The plugins a vault turns on, from its community-plugins.json; none when it has none. */
function enabledPlugins(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    const list = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(list) && list.every((id) => typeof id === "string") ? list : [];
  } catch {
    return [];
  }
}

/**
 * Copies the release files from `source` into the vault's plugin folder, and turns it on
 * beside the plugins the vault already turns on.
 */
export function install(source: string, vault: string): string {
  const manifest = JSON.parse(readFileSync(join(source, "manifest.json"), "utf8")) as {
    id: string;
  };
  const config = join(vault, ".obsidian");
  const folder = join(config, "plugins", manifest.id);
  mkdirSync(folder, { recursive: true });
  for (const file of RELEASE_FILES) {
    if (existsSync(join(source, file))) copyFileSync(join(source, file), join(folder, file));
  }
  const list = join(config, "community-plugins.json");
  const enabled = enabledPlugins(list);
  if (!enabled.includes(manifest.id)) enabled.push(manifest.id);
  writeFileSync(list, `${JSON.stringify(enabled)}\n`);
  return folder;
}

/**
 * A stand-in for the `obsidian` module, enough for main.js to load: the classes it extends as it
 * loads, and what its code names.
 */
function obsidianStub(): Record<string, unknown> {
  class Component {}
  class Plugin extends Component {}
  class Stub {}
  return {
    Plugin,
    Component,
    ItemView: Stub,
    Modal: Stub,
    MarkdownView: Stub,
    PluginSettingTab: Stub,
    Setting: Stub,
    Notice: Stub,
    TFile: Stub,
    TFolder: Stub,
    Keymap: { isModEvent: () => false },
    Platform: { isDesktopApp: true, isMobileApp: false, isMobile: false },
    addIcon: () => undefined,
    setIcon: () => undefined,
    debounce: (callback: () => void) => callback,
    normalizePath: (path: string) => path,
    requestUrl: () => Promise.reject(new Error("no network in the install check")),
  };
}

/** Loads main.js as Obsidian does, and gives what it exports. */
export function load(code: string): { exported: unknown; Plugin: unknown } {
  const obsidian = obsidianStub();
  const module: { exports: Record<string, unknown> } = { exports: {} };
  const require = (id: string): unknown => {
    if (id === "obsidian") return obsidian;
    throw new Error(`main.js requires ${id} as it loads, which Obsidian on mobile does not have.`);
  };
  // The same wrapper Obsidian gives a plugin's code: module, exports and require.
  const run = compileFunction(code, ["module", "exports", "require"], {
    filename: "main.js",
  }) as (module: unknown, exports: unknown, require: unknown) => void;
  run(module, module.exports, require);
  return { exported: module.exports.default ?? module.exports, Plugin: obsidian.Plugin };
}

/** What is wrong with the plugin installed in `folder`, as `package.json` at `root` describes it. */
export function check(folder: string, root: string): string[] {
  const problems: string[] = [];
  for (const file of ["main.js", "manifest.json"]) {
    if (!existsSync(join(folder, file))) problems.push(`${file} is missing.`);
  }
  if (problems.length > 0) return problems;
  const manifest = JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  if (!folder.endsWith(join("plugins", String(manifest.id)))) {
    problems.push(`The folder is not named after the manifest's id, ${String(manifest.id)}.`);
  }
  if (manifest.version !== pkg.version) {
    problems.push(
      `The manifest's version ${String(manifest.version)} is not package.json's ${pkg.version}.`,
    );
  }
  for (const field of [
    "id",
    "name",
    "version",
    "minAppVersion",
    "description",
    "author",
    "isDesktopOnly",
  ]) {
    if (!(field in manifest)) problems.push(`The manifest has no ${field}.`);
  }
  try {
    const { exported, Plugin } = load(readFileSync(join(folder, "main.js"), "utf8"));
    const isPlugin =
      typeof exported === "function" &&
      typeof Plugin === "function" &&
      (exported as { prototype: unknown }).prototype instanceof Plugin;
    if (!isPlugin) problems.push("main.js does not export a Plugin class.");
  } catch (error) {
    problems.push(
      `main.js does not load: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return problems;
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  const given = process.argv[2];
  const vault = given ?? mkdtempSync(join(tmpdir(), "neon-vault-"));
  try {
    const folder = install(root, vault);
    const problems = check(folder, root);
    if (problems.length > 0) {
      for (const problem of problems) console.error(problem);
      process.exitCode = 1;
    } else {
      console.log(`Installed into ${folder}, and it loads.`);
    }
  } finally {
    if (given === undefined) rmSync(vault, { recursive: true, force: true });
  }
}
