/**
 * Copies Neon Teamspace's markdown round-trip corpus into test/corpus/upstream, where the tests
 * hold the codec to it.
 *
 *   bun scripts/sync-corpus.ts [checkout] [ref]
 *
 * The checkout is a clone of Neon Teamspace, NEON_REPO or ../neon-teamspace by default; the ref
 * is NEON_REF or dev, such as feat/obsidian-syntax before that branch lands. The corpus is read
 * from the ref with git, so the checkout's working tree is never touched.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

/** Where the corpus is in Neon Teamspace. */
export const CORPUS = "crates/blocks/tests/corpus";

/** Copies the corpus at `ref` of the checkout `repo` into `out`, replacing what was there. */
export function syncCorpus(repo: string, ref: string, out: string): string[] {
  const listing = execFileSync(
    "git",
    ["-C", repo, "ls-tree", "-r", "--name-only", ref, "--", CORPUS],
    {
      encoding: "utf8",
    },
  );
  const files = listing.split("\n").filter((line) => line !== "");
  if (files.length === 0) throw new Error(`${ref} has no corpus at ${CORPUS}.`);
  rmSync(out, { recursive: true, force: true });
  for (const file of files) {
    const target = join(out, relative(CORPUS, file));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, execFileSync("git", ["-C", repo, "show", `${ref}:${file}`]));
  }
  return files.map((file) => relative(CORPUS, file));
}

if (import.meta.main) {
  const repo =
    process.argv[2] ??
    process.env.NEON_REPO ??
    join(import.meta.dirname, "..", "..", "neon-teamspace");
  const ref = process.argv[3] ?? process.env.NEON_REF ?? "dev";
  const out = join(import.meta.dirname, "..", "test", "corpus", "upstream");
  try {
    const files = syncCorpus(repo, ref, out);
    console.log(`Copied ${files.length} files from ${ref} into ${relative(process.cwd(), out)}.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
