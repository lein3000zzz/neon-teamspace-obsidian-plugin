/** The plugin's tab in Obsidian's settings, as a person uses it. */

import { browser } from "@wdio/globals";

import { PLUGIN } from "./obsidian";

/** Opens Obsidian's settings at the plugin's tab. */
export async function openSettings(): Promise<void> {
  await browser.executeObsidian(({ app }, id) => {
    const setting = (app as unknown as { setting: { open(): void; openTabById(id: string): void } })
      .setting;
    setting.open();
    setting.openTabById(id);
  }, PLUGIN);
  await setting("Server").waitForExist();
}

/** Closes Obsidian's settings. */
export async function closeSettings(): Promise<void> {
  await browser.executeObsidian(({ app }) => {
    (app as unknown as { setting: { close(): void } }).setting.close();
  });
  await browser.$(".modal.mod-settings").waitForExist({ reverse: true });
}

/** An XPath test of an element's class. */
function hasClass(name: string): string {
  return `contains(concat(" ", normalize-space(@class), " "), " ${name} ")`;
}

/** A setting of the tab, by its name. */
export function setting(name: string) {
  return browser.$(
    `//div[contains(@class,"vertical-tab-content")]//div[${hasClass("setting-item")}][.//div[${hasClass("setting-item-name")} and normalize-space(.)=${JSON.stringify(name)}]]`,
  );
}

/** Whether a setting's toggle is on. */
export async function toggled(name: string): Promise<boolean> {
  const toggle = setting(name).$(".checkbox-container");
  return ((await toggle.getAttribute("class")) ?? "").includes("is-enabled");
}

/** Turns a setting's toggle on or off, as a click does. */
export async function toggle(name: string, on: boolean): Promise<void> {
  if ((await toggled(name)) !== on) await setting(name).$(".checkbox-container").click();
}
