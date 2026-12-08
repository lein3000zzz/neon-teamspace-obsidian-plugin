# Contributing to Neon Teamspace for Obsidian

This page covers what a change needs: the development setup, the layout, the checks a pull request must pass, and the conventions. `make` on its own lists every target.

## Development setup

You need [Bun](https://bun.sh) and [Node.js](https://nodejs.org) 22.12 or later. Bun installs the packages and runs the scripts, as it does in Neon Teamspace itself. It runs the TypeScript scripts in `scripts/` without a build step, and its lockfile, `bun.lock`, is text that reviews well. Vitest, ESLint and the build script run on Node.

```sh
make install       # bun install --frozen-lockfile
make dev           # rebuild main.js as files change
```

To try the plugin, link or copy `main.js`, `manifest.json` and `styles.css` into a test vault's `.obsidian/plugins/neon-teamspace/` folder and turn it on under **Settings → Community plugins**. `make install-check VAULT=<folder>` copies them into a vault folder and checks that the plugin loads.

## Layout

| Path                                                                                         | What it holds                                                                                                                                    |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/codec`                                                                                  | The conversion between Neon's markdown and Obsidian notes. Pure: no Obsidian, no I/O.                                                            |
| `src/api`                                                                                    | The client of Neon's REST API, over an `Http` function: `requestUrl` in Obsidian.                                                                |
| `src/auth`                                                                                   | Signing in: OAuth 2.1 with PKCE, and the two ways back from the browser.                                                                         |
| `src/sync`                                                                                   | The sync engine: its state and index, the layout of pages as notes, pull, push, deletions and attachments. `run.ts` sets out one sync.           |
| `src/obsidian`                                                                               | The engine's interfaces over Obsidian: the Vault, FileManager, Editor and MetadataCache, IndexedDB, and the plugin's folder.                     |
| `src/settings.ts`, `src/store.ts`, `src/connection.ts`, `src/settings-tab.ts`, `src/main.ts` | The settings, where they and each device's credentials are kept, the one connection to the server, the settings tab, and the plugin's lifecycle. |
| `test`                                                                                       | The Vitest tests, their fixtures, and the round-trip corpus in `test/corpus`.                                                                    |
| `scripts`                                                                                    | The corpus tools and the install check.                                                                                                          |

Everything outside `src/obsidian`, `src/settings-tab.ts`, `src/main.ts` and `src/api/request-url.ts` runs without Obsidian, so the tests reach it. The engine's tests run it over a vault in memory and a Neon in memory, `test/fixtures`, and `test/sync/matrix.test.ts` runs random changes on both sides against what a sync must never do.

## Checks

`make check` runs what CI runs before it builds. `tsc -b` checks the types of the plugin, and separately of the tests and scripts. ESLint checks Obsidian's rules from `eslint-plugin-obsidianmd`, warnings as errors. Prettier checks the formatting, and Vitest runs the tests. CI then builds, installs the result into a throwaway vault folder, and scans the commits for secrets. The required check for branch protection is `All checks`.

## The integration test

`test/integration` syncs two vaults on the file system with a real Neon Teamspace, beside a teammate on its REST API. `make integration` starts a throwaway server from Neon's images, as Neon's `make e2e-images` builds them, runs the test, and removes the server and its data:

```sh
NEON_SERVER_IMAGE=neon-teamspace-server:local NEON_WEB_IMAGE=neon-teamspace-web:local make integration
```

It needs Docker. Without a server the test is skipped, so `make check` passes without one.

## The corpus

`test/corpus` holds notes, and for each of Neon's markdown dialects, in `d1` and `d2`, what the codec sends for them, the markdown Neon gives back, and the notes pulled from it. For each case the tests check that pulling gives the note, and that pushing the pulled note gives Neon's markdown back exactly. To change a case or add one, edit its `note.md` or `source.md`, list it in `manifest.json`, and write the rest with Neon's own markdown reader and writer:

```sh
NEON_MARKDOWN_1="<command>" NEON_MARKDOWN_2="<command>" make corpus
```

Each command reads markdown on standard input and prints what a server of that dialect makes of it, with block ids, as `scripts/corpus-cases.ts` describes. Neon Teamspace keeps a corpus of its own. `make sync-corpus` copies it into `test/corpus/upstream`, and the tests then check every file its manifest lists the same way.

## Conventions

- Branches come off `dev` and go back into it through pull requests; `main` holds releases.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org): `feat`, `fix`, `docs`, `test`, `chore`, with a scope where it helps, such as `feat(codec)`.
- Every behaviour has a test, and every fix a test that fails without it.
- UI text is in sentence case, and settings headings never say "settings".
- `minAppVersion` is the oldest Obsidian whose API the plugin uses; the lint checks it.
