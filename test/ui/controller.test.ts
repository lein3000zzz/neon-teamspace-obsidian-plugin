import { describe, expect, it, vi } from "vitest";

import { SyncController, type Change } from "../../src/ui/controller";
import { harness } from "../fixtures/sync";

const GENERAL = "Neon/Acme/General";

async function setup(options: { synced?: boolean } = {}) {
  const h = harness();
  const { neon, workspace, teamspace } = h;
  const a = neon.addPage(workspace, { teamspace_id: teamspace }, "Alpha", "Alpha's text");
  if (options.synced !== false) await h.engine.sync();
  const notices: string[] = [];
  const changes: Change[] = [];
  const ui = new SyncController(h.engine, {
    notify: (message) => notices.push(message),
    now: () => h.timers.now,
  });
  ui.subscribe((change) => changes.push(change));
  return { h, a, ui, notices, changes };
}

describe("the panel's controller", () => {
  it("syncs, says what it did, and shows it as running meanwhile", async () => {
    const { h, ui, notices } = await setup({ synced: false });
    const seen: Array<boolean> = [];
    ui.subscribe(() => seen.push(ui.state.running !== null));

    const result = await ui.sync("sync");

    expect(result?.pulled).toHaveLength(1);
    expect(notices).toEqual(["Synced: 1 change from Neon."]);
    expect(seen[0]).toBe(true);
    expect(ui.state.running).toBeNull();
    expect(ui.state.lastSync).toBe(h.timers.now);
    expect(ui.state.last?.result).toBe(result);
  });

  it("passes the engine's progress on, while a sync runs alone", async () => {
    const { ui, changes } = await setup();
    ui.progress({ phase: "pull", done: 1, total: 2 });
    expect(ui.state.progress).toBeNull();

    const running = ui.sync("pull");
    ui.progress({ phase: "pull", done: 1, total: 2 });
    expect(ui.state.progress).toEqual({ phase: "pull", done: 1, total: 2 });
    expect(changes).toContain("progress");
    await running;
    expect(ui.state.progress).toBeNull();
  });

  it("runs one sync at a time", async () => {
    const { h, ui, notices } = await setup();
    const first = ui.sync("sync");
    expect(await ui.sync("push")).toBeNull();
    await first;
    expect(notices).toContain("A sync is running. Wait for it to end.");
    expect(h.neon.count("whoami")).toBe(2);
  });

  it("syncs some notes alone", async () => {
    const { h, a, ui } = await setup();
    const b = h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Beta", "b");
    h.neon.edit(a, "Alpha changed");

    await ui.sync("sync", [`${GENERAL}/Alpha.md`]);

    expect(h.vault.text(`${GENERAL}/Alpha.md`)).toBe("Alpha changed\n");
    expect(h.neon.pages.get(b)).toBeDefined();
    expect(h.vault.text(`${GENERAL}/Beta.md`)).toBeNull();
  });

  it("looks at the vault while a panel is open, and not before", async () => {
    const { h, ui } = await setup();
    await h.vault.write(`${GENERAL}/Alpha.md`, "Alpha's text\n\nMore\n");
    await ui.refresh();
    expect(ui.state.local).toBeNull();

    const close = ui.attach(() => undefined);
    await vi.waitFor(() =>
      expect(ui.state.local?.changes).toEqual([
        expect.objectContaining({ path: `${GENERAL}/Alpha.md`, kinds: ["changed"] }),
      ]),
    );
    expect(ui.open).toBe(true);
    close();
    close();
    expect(ui.open).toBe(false);
  });

  it("looks at the vault once a panel behind another tab is shown, not before", async () => {
    const { h, ui } = await setup();
    let shown = false;
    ui.attach(
      () => undefined,
      () => shown,
    );
    await vi.waitFor(() => expect(ui.state.local).not.toBeNull());
    await h.vault.write(`${GENERAL}/Alpha.md`, "Alpha's text\n\nMore\n");

    expect(ui.vaultChanged()).toBe(false);
    ui.revealed();
    await Promise.resolve();
    expect(ui.state.local?.changes).toEqual([]);

    shown = true;
    ui.revealed();
    await vi.waitFor(() =>
      expect(ui.state.local?.changes).toEqual([
        expect.objectContaining({ path: `${GENERAL}/Alpha.md`, kinds: ["changed"] }),
      ]),
    );
    expect(ui.vaultChanged()).toBe(true);
  });

  it("looks again after a sync, and checks Neon again when it had", async () => {
    const { h, a, ui } = await setup();
    const close = ui.attach(() => undefined);
    await vi.waitFor(() => expect(ui.state.local).not.toBeNull());
    h.neon.edit(a, "From Neon");
    await ui.check();
    expect(ui.state.incoming?.changes).toEqual([
      expect.objectContaining({ pageId: a, kinds: ["changed"] }),
    ]);

    await ui.sync("pull");

    expect(ui.state.incoming?.changes).toEqual([]);
    expect(ui.state.local?.changes).toEqual([]);
    close();
  });

  it("checks Neon only on a device that can sync, and tells a check that failed", async () => {
    const { h, ui } = await setup();
    h.settings.syncs = false;
    await ui.check();
    expect(ui.state.blocker).toMatch(/turn on 'This device syncs with Neon'/);
    expect(ui.state.incoming).toBeNull();
    expect(h.neon.count("workspacePages")).toBe(1);

    h.settings.syncs = true;
    h.neon.dialect = 99;
    await ui.check();
    expect(ui.state.checkError).toMatch(/newer kind of markdown/);
    expect(ui.state.checking).toBe(false);
  });

  it("answers a question, and shows the list without it", async () => {
    const { h, a, ui } = await setup();
    h.vault.remove(`${GENERAL}/Alpha.md`);
    await ui.sync("sync");
    expect(ui.state.ask).toEqual([expect.objectContaining({ kind: "missing", pageId: a })]);

    await ui.resolve(ui.state.ask[0]!, "restore");

    expect(ui.state.ask).toEqual([]);
    expect(ui.state.resolving).toBeNull();
    expect(h.vault.text(`${GENERAL}/Alpha.md`)).toBe("Alpha's text\n");
  });

  it("keeps conflicts until dismissed", async () => {
    const { h, a, ui } = await setup();
    h.neon.edit(a, "Alpha in Neon");
    await h.vault.write(`${GENERAL}/Alpha.md`, "Alpha here\n");
    await ui.sync("sync");
    expect(ui.state.conflicts).toEqual([
      expect.objectContaining({ kind: "block", pageId: a, conflict: "changed" }),
    ]);

    await ui.dismiss(ui.state.conflicts[0]!.id);

    expect(ui.state.conflicts).toEqual([]);
  });

  it("tells a sync that failed", async () => {
    const { h, ui, notices } = await setup();
    h.engine.sync = () => Promise.reject(new Error("Disk full"));
    expect(await ui.sync("sync")).toBeNull();
    expect(notices).toEqual(["Could not sync: Disk full"]);
    expect(ui.state.running).toBeNull();
  });
});
