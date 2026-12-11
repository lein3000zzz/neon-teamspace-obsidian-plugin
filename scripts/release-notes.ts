/**
 * The notes of a release, which the release workflow attaches: where the README says how to
 * install it, what changed, and how to check the provenance of its files. What changed is the
 * commits the tag holds that the version tagged before it does not: the changes squashed into
 * dev from pull requests, without the merges that bring dev into main, or the commits that set
 * the version. A first release lists all of them.
 *
 *   bun scripts/release-notes.ts <tag> [owner/repository]
 *
 * prints the notes of a tag the checkout holds, with the history before it; the repository is
 * GITHUB_REPOSITORY's, or this one's.
 */

import { execFileSync } from "node:child_process";

/** The tags of versions, X.Y.Z and X.Y.Z-beta.N, as git matches them. */
const VERSION_TAGS = "[0-9]*.[0-9]*.[0-9]*";

/** A commit that sets the version, as `make version` and its pull request name it. */
const VERSION_COMMIT = /^chore: version\b/;

const REPOSITORY = "lein3000zzz/neon-teamspace-obsidian-plugin";

export interface Release {
  tag: string;
  repository: string;
  /** The version tagged before, or null for the first release. */
  previous: string | null;
  /** The subjects of the commits since, oldest first, without merges. */
  subjects: string[];
}

/** The notes, in markdown. */
export function releaseNotes(release: Release): string {
  const { tag, repository, previous } = release;
  const changes = release.subjects.filter((subject) => !VERSION_COMMIT.test(subject));
  return [
    `Install it through BRAT, or by hand: see [Install](https://github.com/${repository}/blob/${tag}/README.md#install) in the README.`,
    "",
    previous === null ? "## Changes" : `## Changes since ${previous}`,
    "",
    ...(changes.length === 0
      ? ["None but the version."]
      : changes.map((subject) => `- ${subject}`)),
    "",
    "The files carry a build provenance attestation. To check one:",
    `\`gh attestation verify main.js --repo ${repository}\``,
    "",
  ].join("\n");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

/** The version tagged nearest before `tag`, in its history, or null when there is none. */
export function previousTag(cwd: string, tag: string): string | null {
  try {
    return git(cwd, "describe", "--tags", "--abbrev=0", "--match", VERSION_TAGS, `${tag}^`);
  } catch {
    // A tag on the first commit, or none before it.
    return null;
  }
}

/** The release `tag` makes, from the history in the checkout at `cwd`. */
export function releaseOf(cwd: string, tag: string, repository: string): Release {
  try {
    git(cwd, "rev-parse", "--verify", "--quiet", `${tag}^{commit}`);
  } catch {
    throw new Error(`No tag ${tag} in ${cwd}.`);
  }
  const previous = previousTag(cwd, tag);
  const range = previous === null ? tag : `${previous}..${tag}`;
  // Each commit after those it was made on, whatever their times.
  const log = git(cwd, "log", "--no-merges", "--topo-order", "--reverse", "--format=%s", range);
  return { tag, repository, previous, subjects: log === "" ? [] : log.split("\n") };
}

if (import.meta.main) {
  const [tag, repository] = process.argv.slice(2);
  if (tag === undefined) {
    console.error("Usage: bun scripts/release-notes.ts <tag> [owner/repository]");
    process.exit(2);
  }
  const root = `${import.meta.dirname}/..`;
  const repo = repository ?? process.env.GITHUB_REPOSITORY ?? REPOSITORY;
  process.stdout.write(releaseNotes(releaseOf(root, tag, repo)));
}
