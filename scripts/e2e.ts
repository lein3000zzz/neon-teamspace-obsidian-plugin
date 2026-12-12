/**
 * Runs the end-to-end tests: the plugin in a real Obsidian, on Linux in a container, against a
 * throwaway Neon Teamspace. It starts Neon as the integration test does, from the images
 * NEON_SERVER_IMAGE and NEON_WEB_IMAGE name, under a Compose project of its own, on a free port
 * of this machine's loopback, with a fresh password, admin and keys; builds the tests' image,
 * test/e2e/Dockerfile, as NEON_E2E_IMAGE names it; runs test/e2e/run.sh in it, in Neon's
 * network; then removes the project and its volumes, however the run ended, printing the end of
 * Neon's logs when it failed.
 *
 *   NEON_SERVER_IMAGE=<image> NEON_WEB_IMAGE=<image> bun scripts/e2e.ts
 *
 * - The Obsidian versions WebdriverIO downloads, and Bun's package cache, are kept in the volume
 *   NEON_E2E_CACHE names, neon-teamspace-obsidian-e2e-cache by default, which this makes when it
 *   is missing and keeps afterwards; or, when NEON_E2E_CACHE_DIR names a folder of this machine,
 *   in that folder, as CI keeps them.
 * - Screenshots go to E2E_SCREENS, test/e2e/screens by default, with one of each test that
 *   failed in its `failed` folder. WebdriverIO's logs, and Neon's, go to E2E_LOGS,
 *   test/e2e/logs by default. A run first removes the logs and failed tests' screenshots of the
 *   one before.
 * - On Linux, where what the container writes belongs to its root, the folders it writes into
 *   are given back to the user running this afterwards.
 * - A run still going NEON_E2E_TIMEOUT_MINUTES after it started, 30 by default, is stopped and
 *   fails, and is cleaned up as any other: Neon's logs are written, and the project removed. CI
 *   sets it below its step's own limit, where the runner would end the step with the run still
 *   going and none of that done.
 * - OBSIDIAN_VERSIONS, OBSIDIAN_MOBILE_VERSIONS, E2E_INSTANCES and E2E_SPEC pass through to
 *   test/e2e/wdio.conf.mts.
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";

const root = join(import.meta.dirname, "..");

/** A port of 127.0.0.1 free now. */
function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

/** The minutes NEON_E2E_TIMEOUT_MINUTES gives a run, 30 when it is unset or empty. */
export function timeoutMinutes(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 30;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error(`NEON_E2E_TIMEOUT_MINUTES is not a number of minutes: ${value}`);
  }
  return minutes;
}

/**
 * Runs a command, and returns its exit status. A deadline, in milliseconds since the epoch, kills
 * it then if it is still running, and fails it; SIGKILL, as a client of Docker's may wait out a
 * gentler signal for its container.
 */
export function run(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  deadline = Infinity,
): number {
  const left = deadline - Date.now();
  if (left <= 0) return 1;
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    stdio: "inherit",
    ...(Number.isFinite(left) ? { timeout: left, killSignal: "SIGKILL" as const } : {}),
  });
  return result.status ?? 1;
}

/** Runs a command with both of its outputs written to a file. */
function runInto(file: string, command: string, args: string[], env: NodeJS.ProcessEnv): number {
  const out = openSync(file, "w");
  try {
    const result = spawnSync(command, args, { cwd: root, env, stdio: ["ignore", out, out] });
    return result.status ?? 1;
  } finally {
    closeSync(out);
  }
}

/** The absolute path of a folder, made if it is missing. */
function made(path: string): string {
  const absolute = resolve(path);
  mkdirSync(absolute, { recursive: true });
  return absolute;
}

/** Removes the logs, and the screenshots of failed tests, an earlier run left. */
function clearEarlier(screens: string, logs: string): void {
  rmSync(join(screens, "failed"), { recursive: true, force: true });
  for (const name of readdirSync(logs)) {
    if (name.endsWith(".log")) rmSync(join(logs, name), { force: true });
  }
}

async function main(): Promise<number> {
  const started = Date.now();
  const minutes = timeoutMinutes(process.env.NEON_E2E_TIMEOUT_MINUTES);
  const deadline = started + minutes * 60_000;
  const port = await freePort();
  const project = `neon-obsidian-e2e-${randomBytes(4).toString("hex")}`;
  const image = process.env.NEON_E2E_IMAGE ?? "neon-teamspace-obsidian-e2e:local";
  const cache = process.env.NEON_E2E_CACHE ?? "neon-teamspace-obsidian-e2e-cache";
  const cacheDir = process.env.NEON_E2E_CACHE_DIR ? made(process.env.NEON_E2E_CACHE_DIR) : null;
  const screens = made(process.env.E2E_SCREENS ?? join(root, "test", "e2e", "screens"));
  const logs = made(process.env.E2E_LOGS ?? join(root, "test", "e2e", "logs"));
  clearEarlier(screens, logs);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEON_SERVER_IMAGE: process.env.NEON_SERVER_IMAGE ?? "neon-teamspace-server:local",
    NEON_WEB_IMAGE: process.env.NEON_WEB_IMAGE ?? "neon-teamspace-web:local",
    NEON_PORT: String(port),
    NEON_ADMIN_EMAIL: "admin@e2e.example",
    NEON_ADMIN_PASSWORD: randomBytes(16).toString("hex"),
    NEON_SECRET_KEYS: `e2e:${randomBytes(32).toString("base64")}`,
    POSTGRES_PASSWORD: randomBytes(16).toString("hex"),
    NEON_E2E_IMAGE: image,
    NEON_E2E_CACHE: cache,
    // What test/e2e/compose.yml mounts at /cache: the folder, or else its volume, `cache`.
    NEON_E2E_CACHE_MOUNT: cacheDir ?? "cache",
    E2E_SCREENS: screens,
    E2E_LOGS: logs,
  };
  const compose = [
    "compose",
    "-p",
    project,
    "--project-directory",
    root,
    "-f",
    "test/integration/compose.yml",
    "-f",
    "test/e2e/compose.yml",
  ];
  if (cacheDir === null) {
    const known = spawnSync("docker", ["volume", "inspect", cache], { stdio: "ignore" });
    if (known.status !== 0 && run("docker", ["volume", "create", cache], env) !== 0) return 1;
  }
  let status = 1;
  let built = false;
  try {
    status = run("docker", [...compose, "build", "obsidian"], env, deadline);
    if (status !== 0) return status;
    built = true;
    status = run(
      "docker",
      [...compose, "up", "--detach", "--wait", "postgres", "server", "web"],
      env,
      deadline,
    );
    if (status !== 0) return status;
    status = run("docker", [...compose, "run", "--rm", "--no-deps", "obsidian"], env, deadline);
    return status;
  } finally {
    if (status !== 0 && Date.now() >= deadline) {
      console.error(
        `e2e: stopped, still running after ${minutes} min, the limit NEON_E2E_TIMEOUT_MINUTES sets`,
      );
    }
    runInto(
      join(logs, "neon.log"),
      "docker",
      [...compose, "logs", "--no-color", "--timestamps", "postgres", "server", "web"],
      env,
    );
    if (status !== 0) run("docker", [...compose, "logs", "--no-color", "--tail=60"], env);
    run("docker", [...compose, "down", "--volumes", "--remove-orphans"], env);
    if (built && process.platform === "linux") {
      const written = [screens, logs, ...(cacheDir === null ? [] : [cacheDir])];
      const owner = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
      run(
        "docker",
        [
          "run",
          "--rm",
          ...written.flatMap((path, index) => ["--volume", `${path}:/give/${index}`]),
          image,
          "chown",
          "-R",
          owner,
          ...written.map((_, index) => `/give/${index}`),
        ],
        env,
      );
    }
    console.log(
      `e2e: ${status === 0 ? "passed" : "failed"} in ${Math.round((Date.now() - started) / 1000)} s`,
    );
  }
}

if (import.meta.main) process.exit(await main());
