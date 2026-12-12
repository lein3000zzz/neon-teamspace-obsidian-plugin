/**
 * The Neon panel, the status bar item and the first sync's question, drawn into fake elements
 * with Obsidian's API mocked, and pressed as a person would.
 */

import { describe, expect, it, vi } from "vitest";

import { emptyResult } from "../../src/sync/result";
import type { AskItem, StoredConflict } from "../../src/sync/state";
import { initialState, SyncController, type PanelState } from "../../src/ui/controller";
import { FirstSyncModal } from "../../src/ui/first-sync";
import { NEON_ICON } from "../../src/ui/icon";
import { NeonPanelView, PANEL_VIEW } from "../../src/ui/panel";
import {
  ROW_LIMIT,
  renderPanel,
  renderStatusBar,
  type PanelActions,
  type PanelView,
} from "../../src/ui/render";
import { FakeElement, asElement } from "../fixtures/dom";
import { harness } from "../fixtures/sync";

vi.mock("obsidian", () => import("../fixtures/obsidian"));

const NOW = new Date(2026, 11, 8, 15, 30).getTime();
const GENERAL = "Neon/Acme/General";

/** The panel's actions, each call written down. */
function recorder(files: string[] = []) {
  const calls: unknown[][] = [];
  const actions: PanelActions = {
    sync: (mode) => calls.push(["sync", mode]),
    connect: () => calls.push(["connect"]),
    syncOnly: (paths) => calls.push(["syncOnly", paths]),
    check: () => calls.push(["check"]),
    open: (path, newLeaf) => calls.push(["open", path, newLeaf]),
    openUrl: (url) => calls.push(["openUrl", url]),
    pageUrl: (_workspace, pageId, at) =>
      `https://neon.example.com/w/acme/p/${pageId}${at?.thread ? `?comment=${at.thread}` : ""}`,
    exists: (path) => files.includes(path),
    resolve: (item, choice) => calls.push(["resolve", item.pageId, choice]),
    dismiss: (id) => calls.push(["dismiss", id]),
    acceptStale: (id) => calls.push(["acceptStale", id]),
  };
  return { actions, calls };
}

function draw(state: Partial<PanelState>, files: string[] = []) {
  const root = new FakeElement("div");
  const { actions, calls } = recorder(files);
  const view: PanelView = {
    id: "panel-1",
    collapsed: new Set(),
    redraw: () => renderPanel(asElement(root), full, view, actions, NOW),
  };
  const full = { ...initialState(), ...state };
  const status = renderPanel(asElement(root), full, view, actions, NOW);
  return { root, calls, view, status: status as unknown as FakeElement };
}

const question: AskItem = {
  kind: "missing",
  pageId: "p1",
  path: `${GENERAL}/Plan.md`,
  title: "Plan",
};

const blockConflict: StoredConflict = {
  kind: "block",
  pageId: "p2",
  path: `${GENERAL}/Notes.md`,
  conflict: "changed",
  blockId: "b1",
  threadId: "t1",
  id: "block p2 b1",
  at: NOW,
};

const copyConflict: StoredConflict = {
  kind: "copy",
  pageId: "p3",
  path: `${GENERAL}/Old.md`,
  copy: "Neon conflicts/Old (2026-12-08 15-00).md",
  reason: "no-base",
  id: "copy p3 x",
  at: NOW,
};

describe("the panel", () => {
  it("has Sync, Pull, Push and Check, labelled, in a toolbar", () => {
    const { root, calls } = draw({ lastSync: NOW });
    const toolbar = root.findAll((element) => element.getAttribute("role") === "toolbar")[0]!;
    expect(toolbar.buttons().map((button) => button.name)).toEqual([
      "Sync: pull, then push",
      "Pull from Neon",
      "Push to Neon",
      "Check Neon for changes",
    ]);
    expect(toolbar.buttons().map((button) => button.icon)).toEqual([
      "refresh-cw",
      "arrow-down-to-line",
      "arrow-up-from-line",
      "search",
    ]);
    root.button("Sync: pull, then push").click();
    root.button("Pull from Neon").click();
    root.button("Push to Neon").click();
    root.button("Check Neon for changes").click();
    expect(calls).toEqual([["sync", "sync"], ["sync", "pull"], ["sync", "push"], ["check"]]);
  });

  it("turns its buttons off while a sync runs, or when the device cannot sync", () => {
    const running = draw({ running: { mode: "sync", scope: null } });
    expect(running.root.button("Sync: pull, then push").disabled).toBe(true);
    running.root.button("Sync: pull, then push").click();
    expect(running.calls).toEqual([]);

    const blocked = draw({
      lastSync: NOW,
      blocker: "Connect to Neon in Settings → Neon Teamspace.",
    });
    expect(blocked.root.button("Push to Neon").disabled).toBe(true);
    expect(blocked.status.textContent).toBe("Connect to Neon in Settings → Neon Teamspace.");
    expect(blocked.root.findAll((element) => element.textContent === "Connect")).toEqual([]);
  });

  it("offers to connect when that is what keeps a sync from running", () => {
    const { root, calls } = draw({
      blocker: "Connect to Neon in Settings → Neon Teamspace.",
      connectable: true,
    });
    root.button("Connect").click();
    expect(calls).toEqual([["connect"]]);
  });

  it("offers to send the person's version of an older text a sync kept", () => {
    const stale: StoredConflict = {
      kind: "copy",
      pageId: "p9",
      path: `${GENERAL}/Plan.md`,
      copy: "Neon conflicts/Plan (2026-12-08 15-30).md",
      reason: "stale",
      id: "copy p9 x",
      at: NOW,
    };
    const { root, calls } = draw({ lastSync: NOW, conflicts: [stale] });
    root.button("Send my version of Plan to Neon").click();
    expect(calls).toEqual([["acceptStale", "copy p9 x"]]);
  });

  it("offers no push before the first sync", () => {
    const { root } = draw({});
    expect(root.button("Push to Neon (after the first sync)").disabled).toBe(true);
    expect(root.button("Pull from Neon").disabled).toBe(false);
  });

  it("keeps its live region across drawings, and reads out a new phase, not each step", () => {
    const root = new FakeElement("div");
    const { actions } = recorder();
    const view: PanelView = { id: "p", collapsed: new Set(), redraw: () => undefined };
    const running = (done: number, phase: "pull" | "push" = "pull"): PanelState => ({
      ...initialState(),
      running: { mode: "sync", scope: null },
      progress: { phase, done, total: 5 },
    });
    const status = renderPanel(asElement(root), running(1), view, actions, NOW);
    const [words, count] = (status as unknown as FakeElement).children;
    expect(count!.getAttribute("aria-hidden")).toBe("true");

    expect(renderPanel(asElement(root), running(2), view, actions, NOW)).toBe(status);
    expect((status as unknown as FakeElement).children[0]).toBe(words);
    expect(words!.textContent).toBe("Syncing: reading pages");
    expect(count!.textContent).toBe(" 2 of 5");
    renderPanel(asElement(root), running(1, "push"), view, actions, NOW);
    expect(words!.textContent).toBe("Syncing: sending");
  });

  it("tells what runs in a live region", () => {
    const { status } = draw({
      running: { mode: "pull", scope: null },
      progress: { phase: "pull", done: 2, total: 5 },
    });
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("Pulling: reading pages 2 of 5…");
  });

  it("lists the local changes, each opening its note, and synced alone", () => {
    const { root, calls } = draw(
      {
        lastSync: NOW,
        local: {
          fresh: false,
          changes: [
            {
              path: `${GENERAL}/Alpha.md`,
              pageId: "a",
              kinds: ["changed", "moved"],
              from: "Neon/Acme/Other/Alpha.md",
            },
            { path: `${GENERAL}/Gone.md`, pageId: "g", kinds: ["missing"] },
            { path: `${GENERAL}/New.md`, pageId: null, kinds: ["created"] },
            { path: `${GENERAL}/Old.md`, pageId: "o", kinds: ["deleted"], pending: true },
          ],
        },
      },
      [`${GENERAL}/Alpha.md`, `${GENERAL}/New.md`],
    );
    const list = root.findAll(
      (element) => element.getAttribute("aria-label") === "Local changes",
    )[0]!;
    const rows = list.children;
    expect(rows.map((row) => row.byClass("neon-teamspace-name")[0]!.textContent)).toEqual([
      "Alpha",
      "Gone",
      "New",
      "Old",
    ]);
    // A delete within its grace says how to undo it, and is not synced alone.
    expect(rows[3]!.buttons()).toEqual([]);
    expect(rows[3]!.textContent).toMatch(/put the note back before you sync/);
    expect(rows[0]!.byClass("neon-teamspace-tag").map((tag) => tag.textContent)).toEqual([
      "changed",
      "moved",
    ]);
    expect(rows[0]!.textContent).toContain("From Neon/Acme/Other");
    // A missing note opens nothing, and is not synced alone: the sync asks about it.
    expect(rows[1]!.buttons()).toEqual([]);
    expect(rows[1]!.textContent).toMatch(/asks what to do/);

    rows[0]!.byClass("neon-teamspace-row-main")[0]!.click({ ctrlKey: true });
    root.button("Sync New only").click();
    expect(calls).toEqual([
      ["open", `${GENERAL}/Alpha.md`, "tab"],
      ["syncOnly", [`${GENERAL}/New.md`]],
    ]);
  });

  it("says when the vault has no changes, or has not synced yet", () => {
    expect(draw({ local: { fresh: true, changes: [] } }).root.textContent).toContain(
      "Changes made here are listed after the first sync.",
    );
    expect(draw({ local: { fresh: false, changes: [] } }).root.textContent).toContain(
      "Nothing changed here since the last sync.",
    );
  });

  it("lists Neon's changes once checked, and offers a check before", () => {
    const before = draw({ lastSync: NOW });
    expect(before.root.textContent).toContain("Not checked yet");
    before.root.button("Check Neon").click();
    expect(before.calls).toEqual([["check"]]);

    const { root, calls } = draw(
      {
        lastSync: NOW,
        incoming: {
          at: NOW,
          errors: [],
          changes: [
            {
              pageId: "a",
              workspaceId: "w",
              title: "Alpha",
              path: `${GENERAL}/Alpha.md`,
              kinds: ["changed"],
            },
            {
              pageId: "n",
              workspaceId: "w",
              title: "New page",
              path: `${GENERAL}/New page.md`,
              kinds: ["created"],
            },
          ],
        },
      },
      [`${GENERAL}/Alpha.md`],
    );
    expect(root.textContent).toContain("Checked 15:30.");
    root.button("Open New page in Neon").click();
    root.button("Sync New page only").click();
    expect(calls).toEqual([
      ["openUrl", "https://neon.example.com/w/acme/p/n"],
      ["syncOnly", [`${GENERAL}/New page.md`]],
    ]);
  });

  it("lists conflicts, newest first, with the copy, the thread and a dismiss", () => {
    const { root, calls } = draw({ lastSync: NOW, conflicts: [copyConflict, blockConflict] }, [
      blockConflict.path,
      copyConflict.copy!,
    ]);
    const section = root.byClass("neon-teamspace-section")[0]!;
    expect(section.textContent).toContain("Conflicts");
    const rows = section.byClass("neon-teamspace-row");
    expect(rows.map((row) => row.byClass("neon-teamspace-name")[0]!.textContent)).toEqual([
      "Notes",
      "Old",
    ]);
    expect(rows[0]!.textContent).toMatch(/both versions/);
    root.button("Open the comment thread on Notes in Neon").click();
    root.button("Open your version of Old").click();
    root.button("Dismiss the conflict in Notes").click();
    expect(calls).toEqual([
      ["openUrl", "https://neon.example.com/w/acme/p/p2?comment=t1"],
      ["open", copyConflict.copy, false],
      ["dismiss", "block p2 b1"],
    ]);
  });

  it("asks its questions with three answers, which wait while one is answered", () => {
    const { root, calls } = draw({ lastSync: NOW, ask: [question] });
    const group = root.findAll((element) => element.getAttribute("role") === "group")[0]!;
    expect(group.getAttribute("aria-label")).toBe("Answer for Plan");
    expect(group.buttons().map((button) => button.textContent)).toEqual([
      "Restore the note",
      "Stop syncing",
      "Trash in Neon",
    ]);
    expect(group.button("Trash in Neon").hasClass("mod-warning")).toBe(true);
    group.button("Stop syncing").click();
    expect(calls).toEqual([["resolve", "p1", "unlink"]]);

    const answering = draw({ lastSync: NOW, ask: [question], resolving: "p1" });
    expect(answering.root.button("Restore the note").disabled).toBe(true);
  });

  it("folds a section from its heading, which tells whether it is open", () => {
    const { root, view } = draw({ lastSync: NOW, local: { fresh: false, changes: [] } });
    const toggle = root.button(/^Local changes/);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe("panel-1-local");
    expect(toggle.parent!.getAttribute("role")).toBe("heading");

    toggle.focus();
    toggle.click();

    expect(view.collapsed.has("local")).toBe(true);
    const folded = root.button(/^Local changes/);
    expect(folded.getAttribute("aria-expanded")).toBe("false");
    expect(root.textContent).not.toContain("Nothing changed here");
    // The focus stays on the heading drawn again.
    expect(folded.ownerDocument.activeElement).toBe(folded);
  });

  for (const [label, busy] of [
    ["Sync: pull, then push", { running: { mode: "sync" as const, scope: null } }],
    ["Check Neon for changes", { checking: true }],
  ] as const) {
    it(`keeps the focus in the panel while ${label} runs, and gives it back after`, () => {
      const root = new FakeElement("div");
      const { actions } = recorder();
      let state: PanelState = { ...initialState(), lastSync: NOW };
      const view: PanelView = {
        id: "panel-1",
        collapsed: new Set(),
        redraw: () => renderPanel(asElement(root), state, view, actions, NOW),
      };
      view.redraw();
      root.button(label).focus();

      state = { ...state, ...busy };
      view.redraw();
      const document = root.ownerDocument;
      expect(root.button(label).disabled).toBe(true);
      expect(document.activeElement !== null && root.contains(document.activeElement)).toBe(true);

      state = { ...initialState(), lastSync: NOW };
      view.redraw();
      expect(document.activeElement).toBe(root.button(label));
    });
  }

  it("keeps the focus in the panel as an answer runs, and on the answers after", () => {
    const root = new FakeElement("div");
    const { actions } = recorder();
    let state: PanelState = { ...initialState(), lastSync: NOW, ask: [question] };
    const view: PanelView = {
      id: "panel-1",
      collapsed: new Set(),
      redraw: () => renderPanel(asElement(root), state, view, actions, NOW),
    };
    view.redraw();
    root.button("Restore the note").focus();
    state = { ...state, resolving: "p1" };
    view.redraw();
    const document = root.ownerDocument;
    expect(document.activeElement !== null && root.contains(document.activeElement)).toBe(true);
    state = { ...state, resolving: null };
    view.redraw();
    expect(document.activeElement).toBe(root.button("Restore the note"));
  });

  it("lists the last sync's problems", () => {
    const result = emptyResult("sync");
    result.errors.push({
      message: "Could not pull Neon/Acme/General/Alpha.md: busy",
      path: `${GENERAL}/Alpha.md`,
    });
    const { root } = draw({ lastSync: NOW, last: { at: NOW, result } }, [`${GENERAL}/Alpha.md`]);
    expect(root.textContent).toContain("Problems in the last sync");
    expect(root.textContent).toContain("busy");
  });

  it("lists the notes the last sync left as Obsidian was writing them, and why", () => {
    const result = emptyResult("sync");
    const saving = `${GENERAL}/Alpha.md`;
    const marked = `${GENERAL}/Beta.md`;
    const busy = `${GENERAL}/Delta.md`;
    result.waiting.push(saving, marked, `${GENERAL}/Gamma.md`, busy);
    result.saving.push(
      { path: saving, why: "saving" },
      { path: marked, why: "marked" },
      { path: busy, why: "busy" },
    );
    const { root, calls } = draw({ lastSync: NOW, last: { at: NOW, result } }, [
      saving,
      marked,
      busy,
    ]);

    const section = root.button(/^Waiting for Obsidian/);
    expect(section.textContent).toBe("Waiting for Obsidian3");
    const rows = root.byClass("neon-teamspace-row");
    expect(rows.map((row) => row.byClass("neon-teamspace-name")[0]!.textContent)).toEqual([
      "Alpha",
      "Beta",
      "Delta",
    ]);
    expect(rows[0]!.byClass("neon-teamspace-detail")[0]!.textContent).toMatch(
      /^Obsidian was saving this note as the sync reached it\. The next sync takes it in\.$/,
    );
    expect(rows[1]!.byClass("neon-teamspace-detail")[0]!.textContent).toMatch(
      /^Obsidian still marks this note as being saved, and the sync cannot tell whether it is\. Another plugin may be holding the save back.*or after you restart Obsidian\.$/,
    );
    // Not seen saving: the sync gave up waiting to tell.
    expect(rows[2]!.byClass("neon-teamspace-detail")[0]!.textContent).toMatch(
      /^Obsidian was busy reading and writing files for too long as the sync reached this note, so the sync could not tell whether a save of it was still to come\. The next sync takes it in\.$/,
    );
    root.button(/^Beta/).click();
    expect(calls).toEqual([["open", marked, false]]);
  });

  it("lists no note waiting for Obsidian when the last sync left none so", () => {
    const result = emptyResult("sync");
    result.waiting.push(`${GENERAL}/Alpha.md`);
    const { root } = draw({ lastSync: NOW, last: { at: NOW, result } });
    expect(root.textContent).not.toContain("Waiting for Obsidian");
  });

  it("says how many rows it leaves out of a long list", () => {
    const changes = Array.from({ length: ROW_LIMIT + 5 }, (_, n) => ({
      path: `${GENERAL}/Note ${n}.md`,
      pageId: null,
      kinds: ["created" as const],
    }));
    const { root } = draw({ lastSync: NOW, local: { fresh: false, changes } });
    expect(root.byClass("neon-teamspace-row")).toHaveLength(ROW_LIMIT);
    expect(root.textContent).toContain("And 5 more.");
  });
});

describe("the status bar item", () => {
  it("tells the last sync, and what waits, with a label for screen readers", () => {
    const item = new FakeElement("div");
    renderStatusBar(asElement(item), { ...initialState(), lastSync: NOW, ask: [question] }, NOW);
    expect(item.textContent).toBe("Neon: synced 15:30, 1 to look at");
    expect(item.getAttribute("aria-label")).toMatch(/Last synced with Neon at 15:30/);
    expect(item.hasClass("neon-teamspace-attention")).toBe(true);
  });
});

describe("the panel's view", () => {
  it("draws the controller's state, and again as it changes", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Alpha", "a");
    await h.engine.sync();
    await h.vault.write(`${GENERAL}/Alpha.md`, "a\n\nmore\n");
    const ui = new SyncController(h.engine, { notify: () => undefined, now: () => NOW });
    const { actions } = recorder();
    const view = new NeonPanelView({} as never, ui, actions, () => NOW);
    expect(view.getViewType()).toBe(PANEL_VIEW);
    expect(view.getDisplayText()).toBe("Neon");
    expect(view.getIcon()).toBe(NEON_ICON);

    await view.onOpen();
    const root = view.contentEl as unknown as FakeElement;
    await vi.waitFor(() => expect(root.textContent).toContain("Alpha"));
    expect(root.byClass("neon-teamspace-tag").map((tag) => tag.textContent)).toEqual(["changed"]);

    // Progress redraws the line alone.
    const before = root.byClass("neon-teamspace-section")[0];
    ui.state = { ...ui.state, running: { mode: "push", scope: null } };
    ui.progress({ phase: "push", done: 1, total: 3 });
    expect(root.byClass("neon-teamspace-section")[0]).toBe(before);
    expect(root.byClass("neon-teamspace-status")[0]!.textContent).toBe("Pushing: sending 1 of 3…");

    await view.onClose();
    expect(ui.open).toBe(false);
  });
});

describe("the panel's view, drawn again as a sync runs", () => {
  it("gives the focus back to the Sync button a sync was started from", async () => {
    const h = harness();
    await h.engine.sync();
    const ui = new SyncController(h.engine, { notify: () => undefined, now: () => NOW });
    const view = new NeonPanelView({} as never, ui, recorder().actions, () => NOW);
    await view.onOpen();
    const root = view.contentEl as unknown as FakeElement;
    root.button("Sync: pull, then push").focus();

    ui.state = { ...ui.state, running: { mode: "sync", scope: null } };
    view.draw();
    ui.state = { ...ui.state, running: null };
    view.draw();

    expect(root.ownerDocument.activeElement).toBe(root.button("Sync: pull, then push"));
  });
});

describe("the panel in a sidebar collapsed, then opened", () => {
  it("looks at the vault's changes made meanwhile once the sidebar opens", async () => {
    const h = harness();
    h.neon.addPage(h.workspace, { teamspace_id: h.teamspace }, "Alpha", "a");
    await h.engine.sync();
    const ui = new SyncController(h.engine, { notify: () => undefined, now: () => NOW });
    const view = new NeonPanelView({} as never, ui, recorder().actions, () => NOW);
    await view.onOpen();
    const container = view.containerEl as unknown as FakeElement;
    const root = view.contentEl as unknown as FakeElement;
    await vi.waitFor(() => expect(root.textContent).toContain("Nothing changed here"));
    // Collapsed, the panel is not shown; a change waits for it to be.
    container.hidden = true;
    await h.vault.write(`${GENERAL}/Alpha.md`, "a\n\nmore\n");
    expect(ui.vaultChanged()).toBe(false);

    // Opening the sidebar fires neither layout-change nor active-leaf-change, only a resize.
    container.hidden = false;
    view.onResize();

    await vi.waitFor(() => expect(root.textContent).toContain("Alpha"));
  });
});

describe("the first sync's question", () => {
  it("sets out the counts, and answers Sync or Cancel", () => {
    const answers: boolean[] = [];
    const plan = {
      notes: 4,
      attachments: 1,
      bytes: 2048,
      existing: 0,
      first: true,
      workspaces: ["Acme"],
      conflicts: "Neon conflicts",
    };
    const modal = new FirstSyncModal({} as never, plan, (yes) => answers.push(yes));
    modal.open();
    const content = modal.contentEl as unknown as FakeElement;
    expect((modal.titleEl as unknown as FakeElement).textContent).toBe("First sync with Neon");
    expect(
      content.findAll((element) => element.tagName === "dt").map((dt) => dt.textContent),
    ).toEqual(["Notes to write", "Attachments to download", "Size"]);
    expect(
      content.findAll((element) => element.tagName === "dd").map((dd) => dd.textContent),
    ).toEqual(["4", "1", "About 2 KB"]);
    content.button("Sync").click();
    expect(answers).toEqual([true]);

    const declined = new FirstSyncModal({} as never, plan, (yes) => answers.push(yes));
    declined.open();
    (declined.contentEl as unknown as FakeElement).button("Cancel").click();
    expect(answers).toEqual([true, false]);
  });

  it("asks about workspaces chosen later by name, with Leave out", () => {
    const answers: boolean[] = [];
    const plan = {
      notes: 1,
      attachments: 0,
      bytes: 10,
      existing: 0,
      first: false,
      workspaces: ["Other"],
      conflicts: "Neon conflicts",
    };
    const modal = new FirstSyncModal({} as never, plan, (yes) => answers.push(yes));
    modal.open();
    expect((modal.titleEl as unknown as FakeElement).textContent).toBe(
      "Sync Other for the first time?",
    );
    (modal.contentEl as unknown as FakeElement).button("Leave out").click();
    expect(answers).toEqual([false]);
  });
});
