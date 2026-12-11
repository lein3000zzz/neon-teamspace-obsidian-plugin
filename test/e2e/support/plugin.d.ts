import type NeonTeamspacePlugin from "../../../src/main";

declare module "wdio-obsidian-service" {
  interface InstalledPlugins {
    neonTeamspace: NeonTeamspacePlugin;
  }
}
