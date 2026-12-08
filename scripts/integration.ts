/**
 * Runs the integration test against a throwaway Neon Teamspace: starts Postgres, the server and
 * its web origin from Neon's images as a Compose project of its own, on a free port of this
 * machine's loopback, with a fresh password, admin and keys; runs test/integration against it;
 * then removes the project and its volumes, however the run ended, printing the containers' logs
 * when it failed.
 *
 *   NEON_SERVER_IMAGE=<image> NEON_WEB_IMAGE=<image> bun scripts/integration.ts
 *
 * The images are those Neon's `make e2e-images` builds, `neon-teamspace-server:local` and
 * `neon-teamspace-web:local` unless the variables name others.
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");

/** A port of 127.0.0.1 free now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): number {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
  return result.status ?? 1;
}

async function main(): Promise<number> {
  const port = await freePort();
  const project = `neon-obsidian-it-${randomBytes(4).toString("hex")}`;
  const admin = { email: "admin@it.example", password: randomBytes(16).toString("hex") };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEON_SERVER_IMAGE: process.env.NEON_SERVER_IMAGE ?? "neon-teamspace-server:local",
    NEON_WEB_IMAGE: process.env.NEON_WEB_IMAGE ?? "neon-teamspace-web:local",
    NEON_PORT: String(port),
    NEON_ADMIN_EMAIL: admin.email,
    NEON_ADMIN_PASSWORD: admin.password,
    NEON_SECRET_KEYS: `it:${randomBytes(32).toString("base64")}`,
    POSTGRES_PASSWORD: randomBytes(16).toString("hex"),
  };
  const compose = ["compose", "-p", project, "-f", "test/integration/compose.yml"];
  let status = 1;
  try {
    status = run("docker", [...compose, "up", "--detach", "--wait"], env);
    if (status !== 0) return status;
    console.log(`testing http://127.0.0.1:${port}`);
    // Vitest runs on Node, as everywhere else in the repository.
    status = run(
      "node",
      [join(root, "node_modules", "vitest", "vitest.mjs"), "run", "test/integration"],
      {
        ...env,
        NEON_IT_URL: `http://127.0.0.1:${port}`,
        NEON_IT_ADMIN_EMAIL: admin.email,
        NEON_IT_ADMIN_PASSWORD: admin.password,
      },
    );
    return status;
  } finally {
    if (status !== 0) run("docker", [...compose, "logs", "--no-color", "--tail=100"], env);
    run("docker", [...compose, "down", "--volumes", "--remove-orphans"], env);
  }
}

process.exit(await main());
