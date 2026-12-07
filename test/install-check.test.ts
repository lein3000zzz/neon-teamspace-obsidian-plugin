import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { check, install, load } from "../scripts/install-check";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

const PLUGIN = `var o = require("obsidian"); class P extends o.Plugin {} module.exports = { default: P };`;

function build(code: string, manifest: Record<string, unknown> = {}): string {
  const source = folder("neon-build-");
  writeFileSync(join(source, "main.js"), code);
  writeFileSync(
    join(source, "manifest.json"),
    JSON.stringify({
      id: "neon-teamspace",
      name: "Neon Teamspace",
      version: "0.1.0",
      minAppVersion: "1.8.7",
      description: "Sync.",
      author: "lein3000zzz",
      isDesktopOnly: false,
      ...manifest,
    }),
  );
  writeFileSync(join(source, "styles.css"), ".a {}\n");
  writeFileSync(join(source, "package.json"), JSON.stringify({ version: "0.1.0" }));
  return source;
}

describe("scripts/install-check.ts", () => {
  it("installs the release files into the vault's plugin folder and turns the plugin on", () => {
    const source = build(PLUGIN);
    const vault = folder("neon-vault-");
    const installed = install(source, vault);
    expect(installed).toBe(join(vault, ".obsidian", "plugins", "neon-teamspace"));
    expect(readFileSync(join(installed, "styles.css"), "utf8")).toBe(".a {}\n");
    expect(
      JSON.parse(readFileSync(join(vault, ".obsidian", "community-plugins.json"), "utf8")),
    ).toEqual(["neon-teamspace"]);
    expect(check(installed, source)).toEqual([]);
  });

  it("turns the plugin on beside the vault's other plugins, once", () => {
    const source = build(PLUGIN);
    const vault = folder("neon-vault-");
    const list = join(vault, ".obsidian", "community-plugins.json");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    writeFileSync(list, '["dataview"]\n');
    install(source, vault);
    install(source, vault);
    expect(JSON.parse(readFileSync(list, "utf8"))).toEqual(["dataview", "neon-teamspace"]);
    writeFileSync(list, "not json");
    install(source, vault);
    expect(JSON.parse(readFileSync(list, "utf8"))).toEqual(["neon-teamspace"]);
  });

  it("finds a main.js that needs Node as it loads, or exports no plugin", () => {
    const needsNode = build(`require("http"); ${PLUGIN}`);
    expect(check(install(needsNode, folder("neon-vault-")), needsNode)[0]).toMatch(/requires http/);
    expect(load(`module.exports = { default: 42 };`).exported).toBe(42);
    const source = build(`module.exports = { default: class {} };`);
    expect(check(install(source, folder("neon-vault-")), source)).toEqual([
      "main.js does not export a Plugin class.",
    ]);
  });

  it("finds a manifest out of step with package.json, or missing a field", () => {
    const source = build(PLUGIN, { version: "0.0.9", author: undefined });
    expect(check(install(source, folder("neon-vault-")), source)).toEqual([
      "The manifest's version 0.0.9 is not package.json's 0.1.0.",
      "The manifest has no author.",
    ]);
  });
});
