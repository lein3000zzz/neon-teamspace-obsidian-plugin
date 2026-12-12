# Neon Teamspace for Obsidian

Sync the workspaces of a [Neon Teamspace](https://github.com/lein3000zzz/neon-teamspace) server with a folder of your Obsidian vault: pages as notes, sub-pages as folders, and their attachments, both ways, when you press Sync.

> This is a beta. Install it through BRAT, or by hand, as below. It needs Obsidian 1.8.7 or later and Neon Teamspace 0.2.3 or later. The [docs](https://neon.lein3000.dev/docs/) cover Neon Teamspace itself.

## Install

[BRAT](https://github.com/TfTHacker/obsidian42-brat) installs the beta and keeps it up to date. BRAT needs Obsidian 1.11.4 or later; on an older Obsidian, [install by hand](#install-by-hand).

1. Install BRAT from **Settings → Community plugins** and turn it on.
2. Run **BRAT: Plugins: Add a beta plugin for testing (with or without version)** from the command palette.
3. Paste `lein3000zzz/neon-teamspace-obsidian-plugin` into **Repository** and press Enter. BRAT looks up the releases and lists them in the menu that says **Select a version**.
4. Choose **Latest version** in that menu, then **Add plugin**. Until a version is chosen, **Add plugin** does nothing. BRAT installs the newest release, betas included, and turns the plugin on, as **Enable after installing the plugin** is ticked.

**BRAT: Plugins: Check for updates to all beta plugins and UPDATE** brings a newer beta in. BRAT also does it each time Obsidian starts, unless you turn **Auto-update plugins at startup** off in its settings.

Choose **Latest version** rather than a numbered one: BRAT keeps a version you choose by its number, and skips the plugin whenever it checks for updates. To follow new releases again, run the command of step 2 for the same repository, and choose **Latest version**, which installs the newest release in its place.

Each release's files carry a build provenance attestation: `gh attestation verify main.js --repo lein3000zzz/neon-teamspace-obsidian-plugin` checks one.

### Install by hand

Before Obsidian 1.11.4, **Settings → Community plugins** offers an old BRAT, which fails to install. Install the plugin by hand instead:

1. Download `main.js`, `manifest.json` and `styles.css` from the newest [release](https://github.com/lein3000zzz/neon-teamspace-obsidian-plugin/releases).
2. Put them in a folder `neon-teamspace` in your vault's `.obsidian/plugins` folder. Folders whose names start with a dot are hidden on macOS and Linux.
3. Under **Settings → Community plugins**, turn community plugins on if they are off, choose **Reload plugins**, then turn on **Neon Teamspace**.

To update, put a newer release's three files in the same folder, and turn the plugin off and on.

## Set up

1. Open **Settings → Neon Teamspace** and enter your server's address.
2. Choose the folder Neon's workspaces go in, `Neon` unless you change it. It must be empty, or new, when you first connect.
3. Turn on **This device syncs with Neon**. If another tool, such as Obsidian Sync or iCloud, already syncs this vault between your devices, turn it on for one device only.
4. Connect, with your Neon account or with an API token:
   - With **Sign in with** on **Neon account**, choose **Connect**. Neon's consent page opens in your browser. Tick the workspaces the vault may read and write, and allow.
   - Or set **Sign in with** to **API token**, and paste into **API token** a token made under **Account → API tokens** in Neon.
5. Choose the workspaces to sync, open the Neon panel from the ribbon, and press **Sync**. The first sync says how many notes and attachments it will write, and their size, before it writes any.

On Linux, where an `obsidian://` link may open a second Obsidian, set **Come back from the browser through** to the loopback address.

## Syncing

Nothing syncs on its own: no timer, and nothing as Obsidian starts. You sync from the panel, a command or a menu.

- The **Neon panel** opens from the ribbon button, the status bar or **Neon Teamspace: Open panel**. Its buttons sync both ways, pull, push, and check Neon. It lists the notes you changed, the pages changed in Neon since your last pull, the conflicts, and the questions a sync left for you. A check lists Neon's pages and pulls nothing.
- **Sync now**, **Pull** and **Push** do the same from the command palette.
- **Sync this only**, on the menu of a note or a folder in Neon's folder, syncs those notes alone. **Sync the current note only** does it for the open note.
- The status bar shows a sync's progress, the time of the last one, and how many things wait for you in the panel.

## What syncs

- Each workspace you choose becomes a folder, `Neon/<Workspace>/<Teamspace>/…`, with your private pages under `Private`. A page with sub-pages is `Page.md` beside a `Page/` folder. A workspace's files go in its `_attachments` folder.
- Renames and moves go both ways. When both sides renamed or moved the same page, Neon's name and place stand.
- Links between pages are wikilinks in Obsidian and page mentions in Neon, and stay right across renames.
- Callouts, `==highlights==` and embeds become Neon's own. Math, footnotes, tags and block references stay as text.
- `%%comments%%`, HTML comments and a note's front matter stay in your vault and are never sent.
- A note you make in a page's folder becomes a sub-page of that page. A new folder gets an empty note beside it, which becomes its page.

## Conflicts

Neon merges a note changed on both sides block by block, so edits to different paragraphs just combine. Where both changed the same block, Neon keeps both versions, its own first, and starts a comment thread on them. When there is nothing to merge on, your version goes to a `Neon conflicts` folder beside Neon's folder, and the note takes Neon's version. The panel lists each conflict until you dismiss it or delete the copy, with links to the copy and to the comment thread in Neon.

## Deletions

Nothing is deleted for good on either side. Pages go to Neon's trash, and notes to the trash you chose in Obsidian's settings.

- A note you delete trashes its page at the next sync. Put it back before then to keep the page.
- A page with sub-pages, a note missing without a delete Obsidian saw, and a note moved out of Neon's folder wait for your answer in the panel: trash the page, bring the note back, or stop syncing it.
- Deleting a folder, however few notes it holds, or more than three notes at once, trashes nothing on its own either: the panel asks about each.
- A question about a page with sub-pages says so: trashing it trashes its sub-pages in Neon too, and their notes here.
- A page trashed in Neon sends its note to the trash. If you changed the note, your version goes to the conflicts folder first.
- Attachments you delete stay in Neon.

## Limits

- Databases and their rows, and pages shared with you from outside your teamspaces, do not sync yet.
- One device should sync a vault. If another tool carries the vault between devices, turn syncing on for one of them. A device that starts syncing a vault another one synced, or that syncing is switched back to after another device synced the vault, takes in the notes that match their pages, keeps the others' versions in the conflicts folder where a page differs, and asks before making a page of any note it cannot match. It tells another device synced by a mark the sync leaves in the plugin's `data.json`, so the other tool must carry that file too.
- The first sync reads every page before it asks, which takes time, and memory on a phone, for a large workspace.
- A phone leaves out attachments over 50 MB, both ways, and downloads none whose size Neon does not tell. A desktop leaves out those over 1 GB.
- When Neon renames a workspace or a teamspace, its whole folder is renamed, with any files of yours in it.
- A note taken back to exactly the text it had before one of the last ten changes pulled into it looks like an old copy coming back, from a backup or an editor left open, and so does a note whose file is older than the sync's last write of it, as a backup that keeps files' times puts back. The sync keeps it in the conflicts folder instead of sending it; **Send my version** on the conflict in the panel sends it after all.
- When Neon makes a new note's page but its answer never arrives, and someone changes that page before your next sync takes it in, the note can end up as a second page beside the first. Nothing is lost, and you can trash the one you don't want.
- On Obsidian 1.12 and earlier, a note that two writes reach at once, such as another plugin stamping its front matter as it saves, can stay marked as saving until Obsidian restarts. When Neon Teamspace sees the two writes happen, it tells that mark from a save under way and syncs the note. When it didn't see them, as for a note marked before the plugin started, it can't tell the mark from a save another plugin holds back, so it leaves the note waiting and the panel says why. Restarting Obsidian clears the mark. Once a note is marked for good, the mark no longer shows its later saves, so the sync can't see a save of it that another plugin holds back before it reaches the disk.
- Before the sync writes into a note, it waits for Obsidian to finish the reads and writes under way, so that a save of a tab closed meanwhile can't land over what it wrote. If Obsidian stays busy for more than about ten seconds, the sync leaves the note for the next sync and the panel says so. Links to a page Neon renamed meanwhile are the exception: the sync rewrites them only once, so if Obsidian was too busy, they keep the old name, the sync reports it, and you fix them by hand.

## Network use and your data

The plugin talks only to the Neon Teamspace server you enter, to read and write the pages of the workspaces you choose, and it needs an account there. It sends no telemetry.

What a device signs in with, the connection's tokens or a pasted API token, is kept in Obsidian's local storage on that device, outside the vault. It is never written to the plugin's `data.json`, so a sync tool never carries it to your other devices: each device that syncs connects on its own. Disconnecting revokes the connection on the server.

## License

MIT, see [LICENSE](LICENSE). [CONTRIBUTING.md](CONTRIBUTING.md) covers building and testing the plugin.
