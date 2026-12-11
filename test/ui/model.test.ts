import { describe, expect, it } from "vitest";

import { emptyResult } from "../../src/sync/result";
import type { AskItem, StoredConflict } from "../../src/sync/state";
import { initialState, type PanelState } from "../../src/ui/controller";
import {
  askChoices,
  askText,
  conflictText,
  localDetail,
  menuScope,
  panelStatus,
  planNote,
  planRows,
  planTitle,
  progressText,
  splitPath,
  statusText,
  when,
} from "../../src/ui/model";

const NOW = new Date(2026, 11, 8, 15, 30).getTime();

function state(patch: Partial<PanelState> = {}): PanelState {
  return { ...initialState(), ...patch };
}

const item = (kind: AskItem["kind"]): AskItem => ({
  kind,
  pageId: "p",
  path: "Neon/A/General/Plan.md",
  title: "Plan",
});

describe("the words of the panel and the status bar", () => {
  it("tell a moment as the time today, and with its day before", () => {
    expect(when(new Date(2026, 11, 8, 9, 5).getTime(), NOW)).toBe("09:05");
    expect(when(new Date(2026, 11, 7, 23, 59).getTime(), NOW)).toBe("7 Dec, 23:59");
    expect(when(new Date(2025, 0, 2, 8, 0).getTime(), NOW)).toBe("2 Jan 2025");
  });

  it("tell how far a sync is", () => {
    expect(progressText("sync", null)).toBe("Syncing…");
    expect(progressText("pull", { phase: "pull", done: 3, total: 12 })).toBe(
      "Pulling: reading pages 3 of 12…",
    );
    expect(progressText("push", { phase: "push", done: 0, total: 1, path: "x.md" })).toBe(
      "Pushing: sending…",
    );
  });

  it("put in the status bar what runs, when the last sync was, and what waits", () => {
    expect(statusText(state(), NOW).text).toBe("Neon: not synced yet");
    expect(statusText(state({ running: { mode: "pull", scope: null } }), NOW).text).toBe(
      "Neon: pulling…",
    );
    expect(
      statusText(
        state({
          running: { mode: "sync", scope: null },
          progress: { phase: "list", done: 1, total: 2 },
        }),
        NOW,
      ),
    ).toEqual({
      text: "Neon: listing Neon's pages 1 of 2…",
      label: "Syncing: listing Neon's pages 1 of 2…",
    });
    const synced = state({ lastSync: new Date(2026, 11, 8, 14, 5).getTime() });
    expect(statusText(synced, NOW)).toEqual({
      text: "Neon: synced 14:05",
      label: "Last synced with Neon at 14:05.",
    });
    const waiting = statusText({ ...synced, ask: [item("missing")] }, NOW);
    expect(waiting.text).toBe("Neon: synced 14:05, 1 to look at");
    expect(waiting.label).toMatch(/1 thing waits for you in the Neon panel/);
    expect(
      statusText(state({ blocker: "Connect to Neon in Settings → Neon Teamspace." }), NOW),
    ).toEqual({
      text: "Neon: not syncing",
      label: "Connect to Neon in Settings → Neon Teamspace.",
    });
    const declined = { ...emptyResult("sync"), ran: false, errors: [{ message: "No." }] };
    expect(statusText({ ...synced, last: { at: NOW, result: declined } }, NOW)).toEqual({
      text: "Neon: not synced",
      label: "No.",
    });
  });

  it("put at the top of the panel what keeps it from syncing", () => {
    expect(
      panelStatus(
        state({ blocker: "Choose the workspaces to sync in Settings → Neon Teamspace." }),
        NOW,
      ),
    ).toBe("Choose the workspaces to sync in Settings → Neon Teamspace.");
    expect(panelStatus(state({ lastSync: NOW }), NOW)).toBe("Last synced 15:30.");
    const stopped = {
      ...emptyResult("sync"),
      ran: false,
      errors: [{ message: "Neon did not answer." }],
    };
    expect(panelStatus(state({ lastSync: NOW, last: { at: NOW, result: stopped } }), NOW)).toBe(
      "The last sync did not run: Neon did not answer.",
    );
  });

  it("say what the next sync does with a change made here", () => {
    expect(localDetail({ path: "a.md", pageId: "p", kinds: ["deleted"], pending: true })).toMatch(
      /put the note back before you sync/,
    );
    expect(localDetail({ path: "a.md", pageId: "p", kinds: ["deleted"] })).toMatch(/trashes/);
    expect(
      localDetail({ path: "a.md", pageId: "p", kinds: ["deleted"], asks: "sub-pages" }),
    ).toMatch(/has sub-pages, so the sync asks/);
    expect(localDetail({ path: "N/B/a.md", pageId: "p", kinds: ["moved"], from: "N/A/a.md" })).toBe(
      "From N/A",
    );
    expect(localDetail({ path: "N/b.md", pageId: "p", kinds: ["renamed"], from: "N/a.md" })).toBe(
      "Was a",
    );
    expect(localDetail({ path: "a.md", pageId: null, kinds: ["created"] })).toBeNull();
    expect(splitPath("Neon/Acme/Plan.md")).toEqual({ name: "Plan", folder: "Neon/Acme" });
  });

  it("explain each kind of conflict", () => {
    const block: StoredConflict = {
      kind: "block",
      pageId: "p",
      path: "a.md",
      conflict: "changed",
      blockId: "b",
      threadId: "t",
      id: "x",
      at: 0,
    };
    expect(conflictText(block)).toMatch(/both versions/);
    for (const reason of [
      "no-base",
      "base-unrelated",
      "view-only",
      "trashed",
      "gone",
      "renamed-both",
      "stale",
    ] as const) {
      expect(
        conflictText({ kind: "copy", pageId: "p", path: "a.md", reason, id: "y", at: 0 }),
      ).not.toBe("");
    }
  });

  it("offer three answers to each question, trashing last", () => {
    for (const kind of ["missing", "deleted-parent", "moved-out"] as const) {
      const choices = askChoices(item(kind));
      expect(choices).toHaveLength(3);
      expect(choices[2]!.choice).toBe("trash");
    }
    expect(askChoices(item("moved-out")).map((choice) => choice.choice)).toEqual([
      "keep",
      "restore",
      "trash",
    ]);
    expect(askChoices(item("moved-out")).map((choice) => choice.label)).toEqual([
      "Leave the page in Neon",
      "Bring Neon's copy back",
      "Trash in Neon",
    ]);
    expect(askText(item("moved-out"))).toMatch(/your moved note stays yours/);
  });

  it("tell why a deleted note's page waits, and what a trash of a parent takes", () => {
    expect(localDetail({ path: "a.md", pageId: "p", kinds: ["deleted"], asks: "folder" })).toBe(
      "Deleted with its folder. The sync asks about each note before trashing anything in Neon.",
    );
    expect(localDetail({ path: "a.md", pageId: "p", kinds: ["deleted"], asks: "many" })).toMatch(
      /^One of more than three notes deleted at once\./,
    );
    const deleted = { kind: "deleted" as const, pageId: "p", path: "N/a.md", title: "a" };
    expect(askText({ ...deleted, why: "many" })).toMatch(
      /^You deleted more than three notes at once, this one among them\./,
    );
    expect(askText({ ...deleted, why: "folder" })).not.toMatch(/folder's|more than three/);
    expect(askChoices(deleted).map((choice) => choice.label)[2]).toBe("Trash in Neon");
    expect(askChoices({ ...deleted, subPages: 3 }).map((choice) => choice.label)[2]).toBe(
      "Trash with sub-pages",
    );
    const missing = { kind: "missing" as const, pageId: "p", path: "N/a.md", title: "a" };
    expect(askText({ ...missing, subPages: 3 })).toMatch(/3 sub-pages in Neon/);
  });

  it("set out the first sync's numbers", () => {
    const plan = {
      notes: 12,
      attachments: 3,
      bytes: 4 * 1024 * 1024,
      existing: 0,
      first: true,
      workspaces: ["Acme"],
      conflicts: "Neon conflicts",
    };
    expect(planRows(plan)).toEqual([
      { label: "Notes to write", value: "12" },
      { label: "Attachments to download", value: "3" },
      { label: "Size", value: "About 4.0 MB" },
    ]);
    expect(planRows({ ...plan, existing: 2 })).toContainEqual({
      label: "Notes already here",
      value: "2",
    });
    expect(planNote({ ...plan, existing: 2 })).toMatch(/goes to Neon conflicts/);
    expect(planNote({ ...plan, existing: 2 })).toMatch(/wait for your answer/);
    expect(planNote(plan)).not.toMatch(/conflicts/);
    expect(planTitle(plan)).toBe("First sync with Neon");
  });

  it("ask about workspaces chosen later as such, leaving the others to sync", () => {
    const plan = {
      notes: 2,
      attachments: 0,
      bytes: 10,
      existing: 0,
      first: false,
      workspaces: ["Other"],
      conflicts: "Neon conflicts",
    };
    expect(planTitle(plan)).toBe("Sync Other for the first time?");
    expect(planNote(plan)).toMatch(/Leave out skips only these/);
    expect(planNote(plan)).not.toMatch(/first sync sends nothing/);
  });
});

describe("Sync this only", () => {
  it("syncs the notes and folders in the root folder a menu is for", () => {
    expect(menuScope([{ path: "Neon/Acme/Plan.md", folder: false }], "Neon")).toEqual([
      "Neon/Acme/Plan.md",
    ]);
    expect(
      menuScope(
        [
          { path: "Neon/Acme", folder: true },
          { path: "Neon/Acme/_attachments/a.png", folder: false },
          { path: "Elsewhere.md", folder: false },
        ],
        "Neon",
      ),
    ).toEqual(["Neon/Acme"]);
    expect(menuScope([{ path: "Notes/Elsewhere.md", folder: false }], "Neon")).toBeNull();
    // A folder holding the root folder syncs everything.
    expect(menuScope([{ path: "Work", folder: true }], "Work/Neon")).toEqual(["Work"]);
  });
});
