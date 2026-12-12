/**
 * Prints the Obsidian versions the end-to-end tests would run now, on Linux on this machine's
 * architecture, as one word: the version of obsidian-launcher, which lays out the downloads, then
 * each `app/installer` pair OBSIDIAN_VERSIONS and OBSIDIAN_MOBILE_VERSIONS resolve to, read as
 * test/e2e/compose.yml passes them on to the tests. CI names its cache of Obsidian's downloads
 * after it, so that a new Obsidian starts a new cache rather than growing the old one.
 *
 *   bun scripts/e2e-versions.ts   # 3.5.0-1.15.1-1.15.1_1.8.7-1.5.8
 *
 * It reads the list of versions from wdio-obsidian-service's repository, keeping it in a
 * temporary folder it removes afterwards, and `earliest` from manifest.json's minAppVersion.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseObsidianVersions } from "wdio-obsidian-service";

/**
 * The versions asked for, as test/e2e/compose.yml hands them to the tests: an empty
 * OBSIDIAN_VERSIONS takes the default, as an unset one does, while an empty
 * OBSIDIAN_MOBILE_VERSIONS asks for no mobile run.
 */
export function requested(env: NodeJS.ProcessEnv): { desktop: string; mobile: string } {
  const desktop = env.OBSIDIAN_VERSIONS;
  return {
    desktop: desktop === undefined || desktop === "" ? "earliest/earliest latest/latest" : desktop,
    mobile: env.OBSIDIAN_MOBILE_VERSIONS ?? "latest/latest",
  };
}

/** The word naming a set of downloads: the launcher's version, then the pairs, sorted. */
export function versionsKey(launcher: string, pairs: Array<[string, string]>): string {
  const unique = [...new Set(pairs.map(([app, installer]) => `${app}-${installer}`))].sort();
  return [launcher, unique.join("_")].join("-");
}

async function main(): Promise<void> {
  const require = createRequire(import.meta.url);
  const { version } = JSON.parse(
    readFileSync(require.resolve("obsidian-launcher/package.json"), "utf8"),
  ) as { version: string };
  const cacheDir = mkdtempSync(join(tmpdir(), "neon-e2e-versions-"));
  try {
    const options = { cacheDir, platform: "linux" as const };
    const versions = requested(process.env);
    const desktop = await parseObsidianVersions(versions.desktop, options);
    const mobile =
      versions.mobile.trim() === "" ? [] : await parseObsidianVersions(versions.mobile, options);
    console.log(versionsKey(version, [...desktop, ...mobile]));
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
