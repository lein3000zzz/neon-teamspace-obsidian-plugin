/**
 * Writes the corpus's expected files from its inputs, with Neon's own markdown reader and
 * writer, so the tests hold the codec to what the server really does.
 *
 *   NEON_MARKDOWN="<command>" bun scripts/corpus-cases.ts [case …]
 *
 * NEON_MARKDOWN is a command that reads markdown on standard input and prints what Neon's
 * server stores and gives back for it, block-id lines included: `neon_blocks::markdown`'s
 * `from_markdown`, ids given to every block in order as 0193a5b2-0000-7000-8000-<n in 12 hex
 * digits>, then `to_markdown_with_ids`.
 *
 * For each case it writes pushed.md (what the codec sends for note.md), neon.md (what Neon
 * gives back for it, or for source.md) and pulled.md (the note the codec makes of neon.md), and
 * fails if pushing pulled.md does not give neon.md back exactly.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pull, push, stripBlockIds } from "../src/codec/index.ts";
import type { CodecOptions, Dialect, LineBreaks } from "../src/codec/types.ts";
import { fixtureLinks } from "../test/fixtures/links.ts";

interface Manifest {
  dialect: Dialect;
  notePath: string;
  cases: Array<{ name: string; lineBreaks: LineBreaks }>;
}

const root = join(import.meta.dirname, "..", "test", "corpus");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as Manifest;
const command = process.env.NEON_MARKDOWN;
if (command === undefined || command.trim() === "") {
  console.error("Set NEON_MARKDOWN to a command that runs Neon's markdown reader and writer.");
  process.exit(2);
}

function neon(markdown: string): string {
  return execFileSync("/bin/sh", ["-c", command!], { input: markdown, encoding: "utf8" });
}

const wanted = new Set(process.argv.slice(2));
let failed = false;
for (const entry of manifest.cases) {
  if (wanted.size > 0 && !wanted.has(entry.name)) continue;
  const dir = join(root, "cases", entry.name);
  const options: CodecOptions = {
    dialect: manifest.dialect,
    index: fixtureLinks,
    path: manifest.notePath,
    lineBreaks: entry.lineBreaks,
  };
  const notePath = join(dir, "note.md");
  const note = existsSync(notePath) ? readFileSync(notePath, "utf8") : null;
  let markdown: string;
  if (note !== null) {
    const pushed = push({ ...options, note }).markdown;
    writeFileSync(join(dir, "pushed.md"), pushed);
    markdown = neon(pushed);
  } else {
    markdown = neon(readFileSync(join(dir, "source.md"), "utf8"));
  }
  writeFileSync(join(dir, "neon.md"), markdown);
  const pulled = pull({ ...options, markdown, previous: note }).note;
  writeFileSync(join(dir, "pulled.md"), pulled);
  const again = push({ ...options, note: pulled }).markdown;
  const stable = again === stripBlockIds(markdown).body;
  console.log(
    `${stable ? "ok  " : "FAIL"} ${entry.name}${note !== null && pulled === note ? " (note unchanged)" : ""}`,
  );
  if (!stable) failed = true;
}
process.exit(failed ? 1 : 0);
