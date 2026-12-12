import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import { checkRelease, isBeta, setVersion, type VersionFiles } from "../scripts/release";
import { releaseNotes, releaseOf } from "../scripts/release-notes";

const files = (version: string, versions: Record<string, string> = {}): VersionFiles => ({
  manifest: { id: "neon-teamspace", version, minAppVersion: "1.8.7" },
  pkg: { name: "neon-teamspace-obsidian-plugin", version },
  versions,
});

describe("scripts/release.ts", () => {
  it("passes a release whose three files name its version", () => {
    expect(checkRelease("0.1.0", files("0.1.0", { "0.1.0": "1.8.7" }))).toEqual([]);
    expect(
      checkRelease("0.1.0-beta.2", files("0.1.0-beta.2", { "0.1.0-beta.2": "1.8.7" })),
    ).toEqual([]);
    expect(isBeta("0.1.0-beta.2")).toBe(true);
    expect(isBeta("0.1.0")).toBe(false);
  });

  it("fails one whose files name another version, or a tag that is no version", () => {
    expect(checkRelease("0.2.0", files("0.1.0", { "0.1.0": "1.8.7" }))).toEqual([
      "manifest.json names 0.1.0, not 0.2.0.",
      "package.json names 0.1.0, not 0.2.0.",
      "versions.json has no 0.2.0.",
    ]);
    expect(checkRelease("0.1.0", files("0.1.0", { "0.1.0": "1.7.0" }))).toEqual([
      "versions.json maps 0.1.0 to 1.7.0, not the manifest's minAppVersion 1.8.7.",
    ]);
    for (const tag of ["v0.1.0", "0.1", "0.1.0-rc.1", "0.1.0-beta", "01.1.0", "0.1.0-beta.01"]) {
      expect(checkRelease(tag, files(tag, { [tag]: "1.8.7" })), tag).toHaveLength(1);
    }
  });

  it("writes a version into the three files", () => {
    const set = setVersion("0.1.0-beta.1", files("0.1.0", { "0.1.0": "1.8.7" }));
    expect(set.manifest.version).toBe("0.1.0-beta.1");
    expect(set.pkg.version).toBe("0.1.0-beta.1");
    expect(set.versions).toEqual({ "0.1.0": "1.8.7", "0.1.0-beta.1": "1.8.7" });
    expect(checkRelease("0.1.0-beta.1", set)).toEqual([]);
    expect(() => setVersion("beta", files("0.1.0"))).toThrow(/not a version/);
  });
});

const REPOSITORY = "lein3000zzz/neon-teamspace-obsidian-plugin";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A repository as releases leave it: changes squashed into dev, each with its pull request's
 * number, then dev merged into main, whose merge is tagged with the version.
 */
function history(): string {
  const repo = mkdtempSync(join(tmpdir(), "neon-release-notes-"));
  made.push(repo);
  const git = (...args: string[]): void => {
    execFileSync(
      "git",
      ["-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", "-C", repo, ...args],
      { stdio: "ignore" },
    );
  };
  const commit = (subject: string): void => git("commit", "-q", "--allow-empty", "-m", subject);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  commit("chore: start the repository");
  git("checkout", "-q", "-b", "dev");
  commit("feat: scaffold the plugin (#1)");
  commit("feat: sync pages (#2)");
  commit("chore: version 0.1.0-beta.1 (#3)");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "dev", "-m", "Merge pull request #4 from lein3000zzz/dev");
  git("tag", "0.1.0-beta.1");
  git("checkout", "-q", "dev");
  commit("fix: never take an editor that has not read its note as the note's text (#5)");
  commit("docs: name BRAT's steps as it shows them (#6)");
  commit("chore: version 0.1.0-beta.2 (#7)");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "dev", "-m", "Release 0.1.0-beta.2");
  git("tag", "-a", "0.1.0-beta.2", "-m", "0.1.0-beta.2");
  return repo;
}

describe("scripts/release-notes.ts", () => {
  it("lists every change of the first release, without merges or the version's commit", () => {
    const release = releaseOf(history(), "0.1.0-beta.1", REPOSITORY);

    expect(release.previous).toBeNull();
    expect(releaseNotes(release)).toBe(
      [
        `Install it through BRAT, or by hand: see [Install](https://github.com/${REPOSITORY}/blob/0.1.0-beta.1/README.md#install) in the README.`,
        "",
        "## Changes",
        "",
        "- chore: start the repository",
        "- feat: scaffold the plugin (#1)",
        "- feat: sync pages (#2)",
        "",
        "The files carry a build provenance attestation. To check one:",
        `\`gh attestation verify main.js --repo ${REPOSITORY}\``,
        "",
      ].join("\n"),
    );
  });

  it("lists the changes since the version tagged before", () => {
    const release = releaseOf(history(), "0.1.0-beta.2", REPOSITORY);

    expect(release.previous).toBe("0.1.0-beta.1");
    const notes = releaseNotes(release);
    expect(notes).toContain(`/blob/0.1.0-beta.2/README.md#install`);
    expect(
      notes.split("\n").filter((line) => line.startsWith("- ") || line.startsWith("#")),
    ).toEqual([
      "## Changes since 0.1.0-beta.1",
      "- fix: never take an editor that has not read its note as the note's text (#5)",
      "- docs: name BRAT's steps as it shows them (#6)",
    ]);
    expect(notes).not.toMatch(/Merge|Release 0|chore: version|New Contributors/);
  });

  it("says when nothing but the version changed, and fails for a tag it does not hold", () => {
    expect(
      releaseNotes({
        tag: "0.1.1",
        repository: REPOSITORY,
        previous: "0.1.0",
        subjects: ["chore: version 0.1.1 (#9)"],
      }),
    ).toContain("## Changes since 0.1.0\n\nNone but the version.\n");
    expect(() => releaseOf(history(), "9.9.9", REPOSITORY)).toThrow(/No tag 9\.9\.9/);
  });
});

interface Step {
  name?: string;
  id?: string;
  if?: string;
  "timeout-minutes"?: number;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  run?: string;
}

interface Job {
  if?: string;
  needs?: string[];
  permissions?: Record<string, string>;
  "timeout-minutes"?: number;
  env?: Record<string, string>;
  steps: Step[];
}

interface Workflow {
  on: { push?: { tags?: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}

const workflows = readdirSync(".github/workflows").map((name) => {
  const text = readFileSync(join(".github/workflows", name), "utf8");
  return { name, text, workflow: parse(text) as Workflow };
});

describe("the workflows", () => {
  it("pin every action by its commit", () => {
    for (const { name, workflow } of workflows) {
      for (const job of Object.values(workflow.jobs)) {
        for (const step of job.steps) {
          if (step.uses !== undefined)
            expect(step.uses, `${name}: ${step.uses}`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
        }
      }
    }
  });

  it("pass the required check only when every other job of CI passed", () => {
    const { workflow } = workflows.find(({ name }) => name === "ci.yml")!;
    const { all, ...others } = workflow.jobs;
    expect(all!.if).toBe("always()");
    expect([...all!.needs!].sort()).toEqual(Object.keys(others).sort());
  });

  it("run the end-to-end tests on every pull request, with no secret and a read-only token", () => {
    const { workflow, text } = workflows.find(({ name }) => name === "ci.yml")!;
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(text).not.toMatch(/secrets\.|pull_request_target/);
    const job = workflow.jobs.e2e!;
    expect(job.permissions).toBeUndefined();
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
    // Neon's images, by digest.
    expect(job.env?.NEON_SERVER_IMAGE).toMatch(/^ghcr\.io\/[\w/.-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(job.env?.NEON_WEB_IMAGE).toMatch(/^ghcr\.io\/[\w/.-]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
    const steps = job.steps;
    const index = (match: (step: Step) => boolean): number => steps.findIndex(match);
    const cache = index((step) => step.uses?.startsWith("actions/cache@") === true);
    const run = index((step) => step.run === "make e2e");
    const upload = index((step) => step.uses?.startsWith("actions/upload-artifact@") === true);
    expect(cache).toBeGreaterThan(-1);
    expect(cache).toBeLessThan(run);
    expect(run).toBeLessThan(upload);
    expect(steps[run]!.env?.NEON_E2E_CACHE_DIR).toBeDefined();
    expect(String(steps[cache]!.with?.path)).toContain(steps[run]!.env!.NEON_E2E_CACHE_DIR!);
    expect(steps[upload]!.if).toBe("failure()");
    // A hung run fails its step, so the upload still runs, rather than the job being cancelled.
    expect(steps[run]!["timeout-minutes"]).toBeLessThan(job["timeout-minutes"]!);
    // Before that, the script stops it itself, with minutes left to write Neon's logs and remove
    // Neon: at the step's limit, the runner ends the step and uploads with the run still going.
    const limit = Number(steps[run]!.env?.NEON_E2E_TIMEOUT_MINUTES);
    expect(limit).toBeGreaterThan(0);
    expect(limit + 3).toBeLessThanOrEqual(steps[run]!["timeout-minutes"]!);
  });

  it("fail the end-to-end tests' versions step when they do not resolve, rather than cache under none", () => {
    const { workflow } = workflows.find(({ name }) => name === "ci.yml")!;
    const steps = workflow.jobs.e2e!.steps;
    const versions = steps.find((step) => step.run?.includes("scripts/e2e-versions.ts") === true)!;
    const cache = steps.find((step) => step.uses?.startsWith("actions/cache@") === true)!;
    expect(versions.id).toBe("versions");
    expect(String(cache.with?.key)).toMatch(/-\$\{\{ steps\.versions\.outputs\.key \}\}$/);
    /** The step's script, as GitHub runs one that names no shell, with `bun` doing what it is told. */
    const step = (bun: string): { status: number | null; output: string } => {
      const dir = mkdtempSync(join(tmpdir(), "neon-ci-step-"));
      made.push(dir);
      writeFileSync(join(dir, "bun"), `#!/bin/sh\n${bun}\n`, { mode: 0o755 });
      writeFileSync(join(dir, "step.sh"), versions.run!);
      const output = join(dir, "output");
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-e", join(dir, "step.sh")], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output },
        stdio: "ignore",
      });
      return { status: result.status, output: readFileSync(output, "utf8") };
    };
    expect(step("echo 3.5.0-1.15.1-1.15.1")).toEqual({
      status: 0,
      output: "key=3.5.0-1.15.1-1.15.1\n",
    });
    for (const bun of ["echo 'fetch failed' >&2; exit 1", "exit 0"]) {
      const { status, output } = step(bun);
      expect(status, bun).not.toBe(0);
      expect(output, bun).toBe("");
    }
  });

  it("release on version tags, attesting the files they attach", () => {
    const { workflow } = workflows.find(({ name }) => name === "release.yml")!;
    expect(workflow.on.push?.tags).toEqual([
      "[0-9]+.[0-9]+.[0-9]+",
      "[0-9]+.[0-9]+.[0-9]+-beta.[0-9]+",
    ]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    const job = workflow.jobs.release!;
    expect(job.permissions).toEqual({
      contents: "write",
      "id-token": "write",
      attestations: "write",
    });
    const steps = job.steps;
    const index = (match: (step: Step) => boolean): number => steps.findIndex(match);
    const check = index((step) => step.run?.includes("scripts/release.ts check") === true);
    const build = index((step) => step.run === "bun run build");
    const attest = index(
      (step) => step.uses?.startsWith("actions/attest-build-provenance@") === true,
    );
    const release = index((step) => step.run?.includes("gh release create") === true);
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(build);
    expect(build).toBeLessThan(attest);
    expect(attest).toBeLessThan(release);
    expect(String(steps[attest]!.with?.["subject-path"]).trim().split("\n")).toEqual([
      "main.js",
      "manifest.json",
      "styles.css",
    ]);
    expect(steps[release]!.run).toContain("main.js manifest.json styles.css");
    expect(steps[release]!.run).toContain("--prerelease");
  });

  it("release with the notes the script writes from the history, and no generated ones", () => {
    const { workflow } = workflows.find(({ name }) => name === "release.yml")!;
    const steps = workflow.jobs.release!.steps;
    const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@") === true)!;
    expect(checkout.with?.["fetch-depth"]).toBe(0);
    const notes = steps.findIndex(
      (step) => step.run?.includes("scripts/release-notes.ts") === true,
    );
    const release = steps.findIndex((step) => step.run?.includes("gh release create") === true);
    expect(notes).toBeGreaterThan(-1);
    expect(notes).toBeLessThan(release);
    expect(steps[notes]!.run).toContain('> "$RUNNER_TEMP/notes.md"');
    expect(steps[release]!.run).toContain('--notes-file "$RUNNER_TEMP/notes.md"');
    expect(steps[release]!.run).not.toContain("--generate-notes");
  });
});
