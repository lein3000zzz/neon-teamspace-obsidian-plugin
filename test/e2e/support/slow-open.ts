/**
 * What the specs and the plugin test/e2e/plugins/slow-open share: its id, where it reads its
 * settings, and what it tells of what it saw. That plugin holds back the reads of one note as
 * Obsidian starts, so that the editor Obsidian reopens on it stays empty for a while.
 */

/** The plugin's id, as its manifest names it. */
export const SLOW_OPEN = "neon-e2e-slow-open";

/** Its settings, at the vault's root; without them, it does nothing. */
export const SLOW_OPEN_SETTINGS = "neon-e2e-slow-open.json";

export interface SlowOpenSettings {
  /** The note whose reads are held back. */
  path: string;
  /** For how long, in milliseconds. */
  delay: number;
  /** Whether to start a sync as soon as an editor is open on the note. */
  sync: boolean;
}

/** What the plugin saw, which it leaves in the window as `neonSlowOpen`. */
export interface SlowOpenSeen {
  /** The text of the editor on the note when it first existed, or null before it did. */
  opened: string | null;
  /** Whether a sync was started then. */
  synced: boolean;
}
