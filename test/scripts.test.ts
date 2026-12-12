import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import { run, timeoutMinutes } from "../scripts/e2e";
import { requested, versionsKey } from "../scripts/e2e-versions";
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

describe("scripts/e2e.ts", () => {
  it("kills a command still running at the run's deadline, and fails it", () => {
    const started = Date.now();
    expect(run("sh", ["-c", "exec sleep 30"], process.env, started + 300)).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(run("sh", ["-c", "exit 0"], process.env, Date.now() + 10_000)).toBe(0);
    expect(run("sh", ["-c", "exit 3"], process.env)).toBe(3);
    // Past the deadline, the next command does not start.
    expect(run("sh", ["-c", "exit 0"], process.env, Date.now() - 1)).not.toBe(0);
  });

  it("gives a run the minutes NEON_E2E_TIMEOUT_MINUTES names, 30 without it", () => {
    expect(timeoutMinutes(undefined)).toBe(30);
    expect(timeoutMinutes("")).toBe(30);
    expect(timeoutMinutes("15")).toBe(15);
    expect(timeoutMinutes("0.5")).toBe(0.5);
    for (const value of ["0", "-1", "soon", "Infinity"]) {
      expect(() => timeoutMinutes(value), value).toThrow(/not a number of minutes/);
    }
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

  it("reads the versions asked for as test/e2e/compose.yml hands them to the tests", () => {
    const compose = parse(readFileSync("test/e2e/compose.yml", "utf8")) as {
      services: { obsidian: { environment: Record<string, string> } };
    };
    const { environment } = compose.services.obsidian;
    /** Compose's `${NAME:-default}`, for unset or empty, and `${NAME-default}`, for unset. */
    const interpolate = (value: string, env: Record<string, string>): string =>
      value.replace(
        /\$\{(\w+)(:?)-([^}]*)\}/g,
        (_, name: string, colon: string, fallback: string) => {
          const set = env[name];
          return set === undefined || (colon === ":" && set === "") ? fallback : set;
        },
      );
    for (const env of [
      {},
      { OBSIDIAN_VERSIONS: "" },
      { OBSIDIAN_VERSIONS: "1.9.10/1.9.10" },
      { OBSIDIAN_MOBILE_VERSIONS: "" },
      { OBSIDIAN_MOBILE_VERSIONS: "1.9.10/1.9.10" },
    ]) {
      expect(requested(env), JSON.stringify(env)).toEqual({
        desktop: interpolate(environment.OBSIDIAN_VERSIONS!, env),
        mobile: interpolate(environment.OBSIDIAN_MOBILE_VERSIONS!, env),
      });
    }
  });
});
