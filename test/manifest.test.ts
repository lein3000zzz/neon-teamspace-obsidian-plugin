import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

const manifest = read("manifest.json") as Record<string, unknown>;
const pkg = read("package.json") as Record<string, unknown>;
const versions = read("versions.json") as Record<string, string>;

describe("the release files", () => {
  it("name the same version", () => {
    expect(manifest.version).toBe(pkg.version);
  });

  it("map the version to the minimum app version", () => {
    expect(versions[manifest.version as string]).toBe(manifest.minAppVersion);
  });

  it("describe the plugin as the directory asks", () => {
    expect(manifest.id).toBe("neon-teamspace");
    expect(manifest.name).toBe("Neon Teamspace");
    expect(manifest.author).toBe("lein3000zzz");
    expect(manifest.isDesktopOnly).toBe(false);
    const description = manifest.description as string;
    expect(description.length).toBeLessThanOrEqual(250);
    expect(description.endsWith(".")).toBe(true);
    expect(description).not.toMatch(/obsidian|plugin/i);
  });
});
