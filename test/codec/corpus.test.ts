import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { pull, push, stripBlockIds, withBlockIds } from "../../src/codec";
import type { CodecOptions, Dialect, LineBreaks } from "../../src/codec/types";
import { everyLink, fixtureLinks } from "../fixtures/links";

const root = join(import.meta.dirname, "..", "corpus");

interface Manifest {
  dialects: Dialect[];
  notePath: string;
  cases: Array<{ name: string; about: string; lineBreaks: LineBreaks; unchanged?: Dialect[] }>;
}

const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as Manifest;

const read = (dir: string, file: string): string | null => {
  const path = join(dir, file);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
};

describe("the corpus", () => {
  for (const entry of manifest.cases) {
    for (const dialect of manifest.dialects) {
      describe(`${entry.name}, dialect ${dialect}: ${entry.about}`, () => {
        const dir = join(root, "cases", entry.name);
        const out = join(dir, `d${dialect}`);
        const options: CodecOptions = {
          dialect,
          index: fixtureLinks,
          path: manifest.notePath,
          lineBreaks: entry.lineBreaks,
        };
        const note = read(dir, "note.md");
        const neon = read(out, "neon.md")!;
        const pulled = read(out, "pulled.md")!;

        if (note !== null) {
          it("pushes the note as Neon reads it", () => {
            expect(push({ ...options, note }).markdown).toBe(read(out, "pushed.md"));
          });
        }

        it("pulls Neon's markdown into the note", () => {
          expect(pull({ ...options, markdown: neon, previous: note }).note).toBe(pulled);
        });

        if (note !== null && entry.unchanged?.includes(dialect)) {
          it("pulls the note back as it was written", () => {
            expect(pulled).toBe(note);
          });
        }

        it("pushes the pulled note back as exactly Neon's markdown", () => {
          expect(push({ ...options, note: pulled, base: neon }).markdown).toBe(
            stripBlockIds(neon).body,
          );
        });

        it("keeps every block id, to put back where it stood", () => {
          const { body, ids } = pull({ ...options, markdown: neon });
          expect(withBlockIds(body, ids)).toBe(neon);
        });

        it("pulls the same note again from what it pushed", () => {
          const again = pull({ ...options, markdown: neon, previous: pulled }).note;
          expect(again).toBe(pulled);
        });
      });
    }
  }
});

/** The canonical files of Neon's own corpus, as its manifest lists them, and their dialect. */
function upstreamCorpus(dir: string): { dialect: Dialect; files: string[] } {
  const text = read(dir, "manifest.json");
  if (text === null) return { dialect: 2, files: [] };
  const parsed = JSON.parse(text) as { dialect?: unknown; cases?: Array<{ markdown?: unknown }> };
  const dialect = parsed.dialect === 1 ? 1 : 2;
  const files = (parsed.cases ?? [])
    .map((entry) => entry.markdown)
    .filter((file): file is string => typeof file === "string")
    .map((file) => join(dir, file));
  return { dialect, files };
}

/**
 * Markdown with each embed that is a paragraph alone, as a push escapes it, unescaped: Neon
 * writes such text as Obsidian has it, and a push escapes it again, so that Neon embeds no page
 * the note did not.
 */
const loneEmbedsUnescaped = (markdown: string): string =>
  markdown.replace(/^([ \t>]*)!\\\[\\\[([^\n]*?)\\\]\\\]$/gm, "$1![[$2]]");

const upstream = join(root, "upstream");
const corpus = upstreamCorpus(upstream);

describe.skipIf(corpus.files.length === 0)(
  "Neon's own corpus, copied by scripts/sync-corpus.ts",
  () => {
    for (const file of corpus.files) {
      const markdown = readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
      for (const lineBreaks of ["hard", "soft"] as const) {
        it(`gives ${relative(upstream, file)} back exactly, with ${lineBreaks} line breaks`, () => {
          const options: CodecOptions = {
            dialect: corpus.dialect,
            index: everyLink,
            path: "Note.md",
            lineBreaks,
          };
          const pulled = pull({ ...options, markdown });
          const pushed = push({ ...options, note: pulled.note, base: markdown }).markdown;
          expect(loneEmbedsUnescaped(pushed)).toBe(stripBlockIds(markdown).body);
          expect(withBlockIds(pulled.body, pulled.ids)).toBe(markdown);
        });
      }
    }
  },
);
