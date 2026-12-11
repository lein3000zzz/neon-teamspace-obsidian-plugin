/**
 * The Neon side panel, a view of its own in Obsidian's workspace, like obsidian-git's Source
 * Control view: Sync, Pull, Push and Check at the top, then the questions, the conflicts, the
 * vault's changes and Neon's. It draws the controller's state, and again on every change.
 */

import { ItemView, type WorkspaceLeaf } from "obsidian";

import type { SyncController } from "./controller";
import { NEON_ICON } from "./icon";
import { renderPanel, renderStatus, type PanelActions, type PanelView } from "./render";

/** The panel's view type. */
export const PANEL_VIEW = "neon-teamspace-panel";

let panels = 0;

export class NeonPanelView extends ItemView {
  /** What the panel keeps between drawings: the same each time, as a focus held waits in it. */
  private readonly view: PanelView = {
    id: `neon-teamspace-panel-${(panels += 1)}`,
    collapsed: new Set<string>(),
    redraw: () => this.draw(),
    pendingFocus: null,
  };
  private detach: (() => void) | null = null;
  private status: HTMLElement | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly controller: SyncController,
    private readonly actions: PanelActions,
    private readonly now: () => number = Date.now,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return PANEL_VIEW;
  }

  getDisplayText(): string {
    return "Neon";
  }

  override getIcon(): string {
    return NEON_ICON;
  }

  override onOpen(): Promise<void> {
    this.detach = this.controller.attach(
      (change) => {
        if (change === "progress" && this.status !== null)
          renderStatus(this.status, this.controller.state, this.now());
        else this.draw();
      },
      // A panel in a sidebar tab behind another one, or in a collapsed sidebar, is not shown.
      () => this.containerEl.isShown(),
    );
    this.draw();
    return Promise.resolve();
  }

  override onClose(): Promise<void> {
    this.detach?.();
    this.detach = null;
    return Promise.resolve();
  }

  /**
   * The view's size changed, as when the sidebar it is in opens: that fires neither
   * layout-change nor active-leaf-change, so the panel looks at the vault if it changed while
   * the panel was hidden.
   */
  override onResize(): void {
    this.controller.revealed();
  }

  /** Draws the panel from the controller's state. */
  draw(): void {
    this.status = renderPanel(
      this.contentEl,
      this.controller.state,
      this.view,
      this.actions,
      this.now(),
    );
  }
}
