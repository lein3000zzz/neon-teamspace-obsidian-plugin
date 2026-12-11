import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { checkRelease, isBeta, setVersion, type VersionFiles } from "../scripts/release";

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

interface Step {
  uses?: string;
  with?: Record<string, unknown>;
  run?: string;
}

interface Workflow {
  on: { push?: { tags?: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, { permissions?: Record<string, string>; steps: Step[] }>;
}

const workflows = readdirSync(".github/workflows").map((name) => ({
  name,
  workflow: parse(readFileSync(join(".github/workflows", name), "utf8")) as Workflow,
}));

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
});
