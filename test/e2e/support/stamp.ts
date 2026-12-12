/**
 * What the specs and the plugin test/e2e/plugins/stamp share: its id, and what a spec sets and
 * reads of it. That plugin stamps a note's front matter as Obsidian writes the note, as plugins
 * that keep an "updated" property do.
 */

/** The plugin's id, as its manifest names it. */
export const STAMP = "neon-e2e-stamp";

/** The plugin, as a spec reaches it. */
export interface StampPlugin {
  /** The notes it stamps, by path; none until a spec names them. */
  paths: Set<string>;
  /** The value it gives the property `updated`. */
  stamp: string;
  /** How many stamps it began, each as Obsidian wrote the note. */
  stamped: number;
  /** The notes whose stamp it is writing now. */
  readonly stamping: Set<string>;
}
