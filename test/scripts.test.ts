import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { versionsKey } from "../scripts/e2e-versions";
import { CORPUS, syncCorpus } from "../scripts/sync-corpus";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repository(): string {
  const repo = mkdtempSync(join(tmpdir(), "neon-corpus-"));
  made.push(repo);
  const git = (...args: string[]): void => {
    execFileSync(
      "git",
      ["-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", "-C", repo, ...args],
      {
        stdio: "ignore",
      },
    );
  };
  git("init", "-q", "-b", "dev");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("tag", "before");
  mkdirSync(join(repo, CORPUS, "inline"), { recursive: true });
  writeFileSync(join(repo, CORPUS, "manifest.json"), '{"dialect": 2}\n');
  writeFileSync(join(repo, CORPUS, "inline", "math.md"), "$x$\n");
  git("add", ".");
  git("commit", "-q", "-m", "corpus");
  writeFileSync(join(repo, CORPUS, "inline", "math.md"), "changed in the working tree\n");
  return repo;
}

describe("scripts/sync-corpus.ts", () => {
  it("copies the corpus as the ref has it, replacing what was there", () => {
    const repo = repository();
    const out = mkdtempSync(join(tmpdir(), "neon-corpus-out-"));
    made.push(out);
    writeFileSync(join(out, "stale.md"), "old\n");
    expect(syncCorpus(repo, "dev", out).sort()).toEqual(["inline/math.md", "manifest.json"]);
    expect(readFileSync(join(out, "inline", "math.md"), "utf8")).toBe("$x$\n");
    expect(() => readFileSync(join(out, "stale.md"))).toThrow();
  });

  it("fails when the ref has no corpus", () => {
    const repo = repository();
    expect(() => syncCorpus(repo, "before", join(repo, "out"))).toThrow(/no corpus/);
  });
});

describe("scripts/e2e-versions.ts", () => {
  it("names a set of Obsidian downloads by the launcher's version and each pair once, sorted", () => {
    expect(
      versionsKey("3.5.0", [
        ["1.8.7", "1.5.8"],
        ["1.15.1", "1.15.1"],
        ["1.15.1", "1.15.1"],
      ]),
    ).toBe("3.5.0-1.15.1-1.15.1_1.8.7-1.5.8");
    expect(versionsKey("3.5.0", [["1.15.1", "1.15.1"]])).not.toBe(
      versionsKey("3.6.0", [["1.15.1", "1.15.1"]]),
    );
  });
});
