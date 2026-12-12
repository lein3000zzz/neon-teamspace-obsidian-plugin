/**
 * WebdriverIO's configuration for the end-to-end tests: the plugin, as `make build` leaves it at
 * the repository's root, in a real Obsidian that wdio-obsidian-service downloads and drives.
 * It runs inside the container test/e2e/run.sh prepares; scripts/e2e.ts starts it.
 *
 * - OBSIDIAN_VERSIONS: the desktop versions, `app/installer` pairs, minAppVersion's and the newest
 *   by default. OBSIDIAN_MOBILE_VERSIONS: the versions whose mobile emulation runs the mobile
 *   tests.
 * - E2E_INSTANCES: how many Obsidians run at once. E2E_SPEC: one spec file's name to run alone.
 */

import { join } from "node:path";

import { parseObsidianVersions } from "wdio-obsidian-service";

const env = process.env;
const cacheDir = env.OBSIDIAN_CACHE ?? join(import.meta.dirname, ".obsidian-cache");
const desktop = await parseObsidianVersions(
  env.OBSIDIAN_VERSIONS ?? "earliest/earliest latest/latest",
  { cacheDir },
);
// Empty for none.
const mobileVersions = env.OBSIDIAN_MOBILE_VERSIONS ?? "latest/latest";
const mobile =
  mobileVersions.trim() === "" ? [] : await parseObsidianVersions(mobileVersions, { cacheDir });
console.log(
  `Obsidian versions: desktop ${JSON.stringify(desktop)}, mobile ${JSON.stringify(mobile)}`,
);

const only = env.E2E_SPEC ? [`./specs/${env.E2E_SPEC}`] : null;
const desktopSpecs = only ?? ["./specs/**/*.e2e.ts"];
const mobileSpecs = ["./specs/mobile.e2e.ts"];

const options = (appVersion: string, installerVersion: string) => ({
  appVersion,
  installerVersion,
  // The repository's root, where the build leaves main.js beside manifest.json and styles.css;
  // and, turned off, the plugins specs turn on: one keeps a note's editor empty as Obsidian
  // starts, another stamps a note's front matter as Obsidian writes it.
  plugins: [
    "../..",
    { path: "plugins/slow-open", enabled: false },
    { path: "plugins/stamp", enabled: false },
  ],
  vault: "vault",
});

export const config: WebdriverIO.Config = {
  runner: "local",
  framework: "mocha",
  specs: desktopSpecs,
  maxInstances: Number(env.E2E_INSTANCES ?? 3),
  capabilities: [
    ...desktop.map(([appVersion, installerVersion]) => ({
      browserName: "obsidian",
      "wdio:obsidianOptions": options(appVersion, installerVersion),
      "wdio:exclude": mobileSpecs,
    })),
    ...(only === null || only[0] === mobileSpecs[0]
      ? mobile.map(([appVersion, installerVersion]) => ({
          browserName: "obsidian",
          "wdio:obsidianOptions": { ...options(appVersion, installerVersion), emulateMobile: true },
          "wdio:specs": mobileSpecs,
          "goog:chromeOptions": { mobileEmulation: { deviceMetrics: { width: 390, height: 844 } } },
        }))
      : []),
  ],
  services: ["obsidian"],
  reporters: ["obsidian"],
  mochaOpts: {
    ui: "bdd",
    // A request that never answers waits out the plugin's 60-second limit.
    timeout: 180_000,
  },
  waitforInterval: 100,
  waitforTimeout: 10_000,
  logLevel: "warn",
  cacheDir,
  injectGlobals: false,
  // A window the size of a laptop's screen, through Electron, as newer Electrons answer no
  // WebDriver resize; the mobile emulation sets its own.
  async before(capabilities) {
    const caps = capabilities as WebdriverIO.Capabilities;
    if (caps["wdio:obsidianOptions"]?.emulateMobile !== true) {
      const { browser } = await import("@wdio/globals");
      await browser.execute(() => {
        const electron = (
          window as unknown as {
            electron?: {
              remote: {
                getCurrentWindow(): { unmaximize(): void; setSize(w: number, h: number): void };
              };
            };
          }
        ).electron;
        const current = electron?.remote.getCurrentWindow();
        current?.unmaximize();
        current?.setSize(1440, 900);
      });
    }
  },
};
