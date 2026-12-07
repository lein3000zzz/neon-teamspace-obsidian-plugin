/**
 * Writes the corpus's expected files from its inputs, with Neon's own markdown reader and
 * writer, so the tests hold the codec to what the server really does.
 *
 *   NEON_MARKDOWN_1="<command>" NEON_MARKDOWN_2="<command>" bun scripts/corpus-cases.ts [case …]
 *
 * Each NEON_MARKDOWN_<dialect> is a command that reads markdown on standard input and prints
 * what a Neon server of that markdown dialect stores and gives back for it, block-id lines
 * included: `neon_blocks::markdown`'s `from_markdown`, ids given to every block in order as
 * 0193a5b2-0000-7000-8000-<n in 12 hex digits>, then `to_markdown_with_ids`. A dialect without
 * a command is left as it is.
 *
 * For each case and dialect it writes, in the case's d<dialect> folder, pushed.md (what the
 * codec sends for note.md), neon.md (what Neon gives back for it, or for source.md) and
 * pulled.md (the note the codec makes of neon.md), and fails if pushing pulled.md does not give
 * neon.md back exactly.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pull, push, stripBlockIds } from "../src/codec/index.ts";
import type { CodecOptions, Dialect, LineBreaks } from "../src/codec/types.ts";
import { fixtureLinks } from "../test/fixtures/links.ts";

interface Manifest {
  dialects: Dialect[];
  notePath: string;
  cases: Array<{ name: string; lineBreaks: LineBreaks }>;
}

const root = join(import.meta.dirname, "..", "test", "corpus");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as Manifest;
const commands = new Map(
  manifest.dialects.flatMap((dialect) => {
    const command = process.env[`NEON_MARKDOWN_${dialect}`];
    return command === undefined || command.trim() === "" ? [] : [[dialect, command] as const];
  }),
);
if (commands.size === 0) {
  console.error("Set NEON_MARKDOWN_1 or NEON_MARKDOWN_2 to a command that runs Neon's markdown.");
  process.exit(2);
}

const wanted = new Set(process.argv.slice(2));
let failed = false;
for (const [dialect, command] of commands) {
  const neon = (markdown: string): string =>
    execFileSync("/bin/sh", ["-c", command], { input: markdown, encoding: "utf8" });
  for (const entry of manifest.cases) {
    if (wanted.size > 0 && !wanted.has(entry.name)) continue;
    const dir = join(root, "cases", entry.name);
    const out = join(dir, `d${dialect}`);
    mkdirSync(out, { recursive: true });
    const options: CodecOptions = {
      dialect,
      index: fixtureLinks,
      path: manifest.notePath,
      lineBreaks: entry.lineBreaks,
    };
    const notePath = join(dir, "note.md");
    const note = existsSync(notePath) ? readFileSync(notePath, "utf8") : null;
    let markdown: string;
    if (note !== null) {
      const pushed = push({ ...options, note }).markdown;
      writeFileSync(join(out, "pushed.md"), pushed);
      markdown = neon(pushed);
    } else {
      markdown = neon(readFileSync(join(dir, "source.md"), "utf8"));
    }
    writeFileSync(join(out, "neon.md"), markdown);
    const pulled = pull({ ...options, markdown, previous: note }).note;
    writeFileSync(join(out, "pulled.md"), pulled);
    const again = push({ ...options, note: pulled, base: markdown }).markdown;
    const stable = again === stripBlockIds(markdown).body;
    const unchanged = note !== null && pulled === note ? " (note unchanged)" : "";
    console.log(`${stable ? "ok  " : "FAIL"} d${dialect} ${entry.name}${unchanged}`);
    if (!stable) failed = true;
  }
}
process.exit(failed ? 1 : 0);
