import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { pull, push, stripBlockIds, withBlockIds } from "../../src/codec";
import type { CodecOptions, Dialect, LineBreaks } from "../../src/codec/types";
import { everyLink, fixtureLinks } from "../fixtures/links";

const root = join(import.meta.dirname, "..", "corpus");

interface Manifest {
  dialect: Dialect;
  notePath: string;
  cases: Array<{ name: string; about: string; lineBreaks: LineBreaks }>;
}

const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as Manifest;

const read = (dir: string, file: string): string | null => {
  const path = join(dir, file);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
};

describe("the corpus", () => {
  for (const entry of manifest.cases) {
    describe(`${entry.name}: ${entry.about}`, () => {
      const dir = join(root, "cases", entry.name);
      const options: CodecOptions = {
        dialect: manifest.dialect,
        index: fixtureLinks,
        path: manifest.notePath,
        lineBreaks: entry.lineBreaks,
      };
      const note = read(dir, "note.md");
      const neon = read(dir, "neon.md")!;
      const pulled = read(dir, "pulled.md")!;

      if (note !== null) {
        it("pushes the note as Neon reads it", () => {
          expect(push({ ...options, note }).markdown).toBe(read(dir, "pushed.md"));
        });
      }

      it("pulls Neon's markdown into the note", () => {
        expect(pull({ ...options, markdown: neon, previous: note }).note).toBe(pulled);
      });

      it("pushes the pulled note back as exactly Neon's markdown", () => {
        expect(push({ ...options, note: pulled }).markdown).toBe(stripBlockIds(neon).body);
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
});

/** Every markdown file under a folder. */
function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith(".md") ? [path] : [];
  });
}

/** The dialect the upstream corpus says it is written in, or the newest. */
function upstreamDialect(dir: string): Dialect {
  for (const name of ["manifest.json", "corpus.json"]) {
    const text = read(dir, name);
    if (text === null) continue;
    try {
      const value = (JSON.parse(text) as { dialect?: unknown }).dialect;
      if (value === 1 || value === 2) return value;
    } catch {
      // A manifest of another form names no dialect.
    }
  }
  return 2;
}

const upstream = join(root, "upstream");
const files = markdownFiles(upstream);

describe.skipIf(files.length === 0)("Neon's own corpus, copied by scripts/sync-corpus.ts", () => {
  const dialect = upstreamDialect(upstream);
  for (const file of files) {
    const markdown = readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
    for (const lineBreaks of ["hard", "soft"] as const) {
      it(`gives ${relative(upstream, file)} back exactly, with ${lineBreaks} line breaks`, () => {
        const options: CodecOptions = { dialect, index: everyLink, path: "Note.md", lineBreaks };
        const pulled = pull({ ...options, markdown });
        expect(push({ ...options, note: pulled.note }).markdown).toBe(stripBlockIds(markdown).body);
        expect(withBlockIds(pulled.body, pulled.ids)).toBe(markdown);
      });
    }
  }
});
