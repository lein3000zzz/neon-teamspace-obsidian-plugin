# Neon Teamspace for Obsidian

Sync the workspaces of a [Neon Teamspace](https://github.com/lein3000zzz/neon-teamspace) server with a folder of your Obsidian vault: pages as notes, sub-pages as folders, attachments, databases and boards, both ways, when you press Sync.

> It is in development and not released yet. This version syncs through the commands **Sync now**, **Pull from Neon** and **Push to Neon**; the side panel comes next. The [docs](https://neon.lein3000.dev/docs/) cover Neon Teamspace itself.

## What it does

- Each workspace you choose becomes a folder, `Neon/<Workspace>/<Teamspace>/…`, with your private pages under `Private`. A page with sub-pages is `Page.md` beside a `Page/` folder.
- Links between pages are wikilinks in Obsidian and page mentions in Neon, and stay right across renames.
- Obsidian's own syntax survives the trip: callouts, `==highlights==`, embeds, math, footnotes, tags and block references.
- `%%comments%%` and HTML comments stay in your vault and are never sent, and neither is a page note's own front matter. A database row's properties are its note's front matter.
- Nothing syncs on its own. You press Sync. Nothing is ever deleted for good on either side.
- A note changed both here and in Neon is merged block by block. Where both changed the same block, Neon keeps both versions, one after the other, and flags them with a comment. When there is nothing to merge on, your version goes to a `Neon conflicts` folder beside the root folder, and Neon's takes its place.
- A note you delete trashes its page at the next sync, 10 seconds after the delete unless you undo it. A note missing without a delete the plugin saw, and a page with sub-pages, are left for you to decide. A note moved out of the root folder stops syncing.

## Setting up

1. Open **Settings → Neon Teamspace** and enter your server's address.
2. Choose the folder Neon's workspaces go in, `Neon` unless you change it. It must be empty, or new, when you first connect.
3. Turn on **This device syncs with Neon**. If another tool, such as Obsidian Sync or iCloud, already syncs this vault between your devices, turn it on for one device only.
4. Choose **Connect**. Neon's consent page opens in your browser. Tick the workspaces the vault may read and write, and allow. You can sign in with an API token instead, made under **Account → API tokens** in Neon.
5. Choose the workspaces to sync, then run **Sync now** from the command palette. The first sync says how many notes and attachments it will write before it writes any.

On Linux, where an `obsidian://` link may open a second Obsidian, set **Come back from the browser through** to the loopback address.

## Network use and your data

The plugin talks only to the Neon Teamspace server you enter, to read and write the pages of the workspaces you choose, and it needs an account there. It sends no telemetry.

What a device signs in with, the connection's tokens or a pasted API token, is kept in Obsidian's local storage on that device, outside the vault. It is never written to the plugin's `data.json`, so a sync tool never carries it to your other devices: each device that syncs connects on its own. Disconnecting revokes the connection on the server.

## License

MIT, see [LICENSE](LICENSE).
