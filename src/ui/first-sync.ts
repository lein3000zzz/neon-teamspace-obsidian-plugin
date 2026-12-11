import { Modal, Setting, type App } from "obsidian";

import type { FirstSyncPlan } from "../sync/result";
import { planNote, planRows, planTitle } from "./model";

/**
 * The question a device's first sync asks, with what it will write: how many notes and
 * attachments, and about how many bytes. True when the person chooses Sync.
 */
export class FirstSyncModal extends Modal {
  private answered = false;

  constructor(
    app: App,
    private readonly plan: FirstSyncPlan,
    private readonly done: (yes: boolean) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(planTitle(this.plan));
    const { contentEl } = this;
    contentEl.addClass("neon-teamspace-first-sync");
    const list = contentEl.createEl("dl", { cls: "neon-teamspace-plan" });
    for (const row of planRows(this.plan)) {
      list.createEl("dt", { text: row.label });
      list.createEl("dd", { text: row.value });
    }
    contentEl.createEl("p", { text: planNote(this.plan) });
    new Setting(contentEl)
      .addButton((button) =>
        button.setButtonText(this.plan.first ? "Cancel" : "Leave out").onClick(() => {
          this.close();
        }),
      )
      .addButton((button) =>
        button
          .setButtonText("Sync")
          .setCta()
          .onClick(() => {
            this.answered = true;
            this.close();
          }),
      );
  }

  override onClose(): void {
    this.contentEl.empty();
    this.done(this.answered);
  }
}

/** Asks before a device's first sync. */
export function confirmFirstSync(app: App, plan: FirstSyncPlan): Promise<boolean> {
  return new Promise((resolve) => {
    new FirstSyncModal(app, plan, resolve).open();
  });
}
