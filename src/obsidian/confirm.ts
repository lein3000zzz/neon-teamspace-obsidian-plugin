import { Modal, Setting, type App } from "obsidian";

/** Asks a question with two answers; true for the first. */
export function confirm(app: App, title: string, text: string, yes: string): Promise<boolean> {
  return new Promise((resolve) => {
    let answered = false;
    const modal = new Modal(app);
    modal.titleEl.setText(title);
    modal.contentEl.createEl("p", { text });
    new Setting(modal.contentEl)
      .addButton((button) =>
        button.setButtonText("Cancel").onClick(() => {
          modal.close();
        }),
      )
      .addButton((button) =>
        button
          .setButtonText(yes)
          .setCta()
          .onClick(() => {
            answered = true;
            modal.close();
          }),
      );
    modal.onClose = () => resolve(answered);
    modal.open();
  });
}
