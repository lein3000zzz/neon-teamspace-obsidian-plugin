/**
 * The version a release names, in the three files that hold it: manifest.json, which Obsidian
 * and BRAT read, package.json, and versions.json, which maps each version to the oldest
 * Obsidian it runs on.
 *
 *   bun scripts/release.ts set 0.1.0-beta.1     writes the version into the three files
 *   bun scripts/release.ts check 0.1.0-beta.1   fails unless the three name it
 *
 * A version is X.Y.Z, or X.Y.Z-beta.N for a beta, which BRAT installs and Obsidian's directory
 * does not take. `check` prints `prerelease=true` for a beta and `prerelease=false` otherwise,
 * for the release workflow's output.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A version a release may have: X.Y.Z, or X.Y.Z-beta.N. */
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-beta\.(0|[1-9]\d*))?$/;

/** The three files, as JSON. */
export interface VersionFiles {
  manifest: { version?: unknown; minAppVersion?: unknown } & Record<string, unknown>;
  pkg: { version?: unknown } & Record<string, unknown>;
  versions: Record<string, unknown>;
}

/** Whether a version is a beta's. */
export function isBeta(version: string): boolean {
  return version.includes("-beta.");
}

/** What is wrong with a release of `version` from these files; nothing when it may go. */
export function checkRelease(version: string, files: VersionFiles): string[] {
  if (!VERSION.test(version))
    return [`${version} is not a version a release may have: X.Y.Z, or X.Y.Z-beta.N.`];
  const problems: string[] = [];
  if (files.manifest.version !== version)
    problems.push(`manifest.json names ${String(files.manifest.version)}, not ${version}.`);
  if (files.pkg.version !== version)
    problems.push(`package.json names ${String(files.pkg.version)}, not ${version}.`);
  if (!(version in files.versions)) problems.push(`versions.json has no ${version}.`);
  else if (files.versions[version] !== files.manifest.minAppVersion)
    problems.push(
      `versions.json maps ${version} to ${String(files.versions[version])}, not the manifest's minAppVersion ${String(files.manifest.minAppVersion)}.`,
    );
  return problems;
}

/** The files with `version` written in, mapped to the manifest's minAppVersion. */
export function setVersion(version: string, files: VersionFiles): VersionFiles {
  if (!VERSION.test(version))
    throw new Error(`${version} is not a version a release may have: X.Y.Z, or X.Y.Z-beta.N.`);
  return {
    manifest: { ...files.manifest, version },
    pkg: { ...files.pkg, version },
    versions: { ...files.versions, [version]: files.manifest.minAppVersion },
  };
}

const NAMES = { manifest: "manifest.json", pkg: "package.json", versions: "versions.json" };

function read(root: string): VersionFiles {
  const load = (name: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(root, name), "utf8")) as Record<string, unknown>;
  return { manifest: load(NAMES.manifest), pkg: load(NAMES.pkg), versions: load(NAMES.versions) };
}

function write(root: string, files: VersionFiles): void {
  for (const key of ["manifest", "pkg", "versions"] as const)
    writeFileSync(join(root, NAMES[key]), `${JSON.stringify(files[key], null, 2)}\n`);
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  const [command, version] = process.argv.slice(2);
  if ((command !== "set" && command !== "check") || version === undefined) {
    console.error("Usage: bun scripts/release.ts set|check <version>");
    process.exit(2);
  }
  if (command === "set") {
    write(root, setVersion(version, read(root)));
    console.error(`manifest.json, package.json and versions.json name ${version}.`);
  } else {
    const problems = checkRelease(version, read(root));
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exit(1);
    console.log(`prerelease=${isBeta(version)}`);
  }
}
