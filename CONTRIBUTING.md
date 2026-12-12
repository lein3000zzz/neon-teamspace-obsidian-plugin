# Contributing to Neon Teamspace for Obsidian

This page covers what a change needs: the development setup, the layout, the checks a pull request must pass, releases, and the conventions. `make` on its own lists every target.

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
| `src/ui`                                                                                     | The Neon panel, the status bar and the first sync's question: `controller.ts` holds their state, `model.ts` their words, `render.ts` draws them. |
| `src/obsidian`                                                                               | The engine's interfaces over Obsidian: the Vault, FileManager, Editor and MetadataCache, IndexedDB, and the plugin's folder.                     |
| `src/settings.ts`, `src/store.ts`, `src/connection.ts`, `src/settings-tab.ts`, `src/main.ts` | The settings, where they and each device's credentials are kept, the one connection to the server, the settings tab, and the plugin's lifecycle. |
| `test`                                                                                       | The Vitest tests, their fixtures, and the round-trip corpus in `test/corpus`.                                                                    |
| `scripts`                                                                                    | The corpus tools, the install check, the integration and end-to-end runs, and the release's version check.                                       |

Everything outside `src/obsidian`, `src/ui`, `src/settings-tab.ts`, `src/main.ts` and `src/api/request-url.ts` runs without Obsidian, so the tests reach it directly. The engine's tests run it over a vault in memory and a Neon in memory, `test/fixtures`, and `test/sync/matrix.test.ts` runs random changes on both sides, with syncs of everything and of one note or folder, against what a sync must never do: lose a paragraph, put one paragraph in two pages, or trash a page nobody deleted. Its changes include notes moved out of Neon's folder and back, renamed while Obsidian is closed, moved outside Obsidian while it runs, deleted with another renamed onto their name, deleted with their folder, linked to new attachments, and empty; the plugin starts again, or quits before it saves the last events, and a day passes between syncs; its Neon loses answers, and answers with server errors once the work is done. It asks about a missing note only when the plugin could not have seen it go. `SEEDS`, `FROM` and `STEPS` make its search longer:

```sh
SEEDS=800 STEPS=10 npx vitest run test/sync/matrix.test.ts
```

The tests of `src/ui` and `src/main.ts` load them with the `obsidian` module mocked by `test/fixtures/obsidian.ts`, and draw into the fake elements of `test/fixtures/dom.ts`, which a test reads by role, label and text, and clicks. The plugin itself never syncs on its own: a test holds it to no request and no timer as it loads.

## Checks

`make check` runs what CI runs before it builds. `tsc -b` checks the types of the plugin, and separately of the tests and scripts. ESLint checks Obsidian's rules from `eslint-plugin-obsidianmd`, warnings as errors. Prettier checks the formatting, and Vitest runs the tests. CI then builds, installs the result into a throwaway vault folder, scans the commits for secrets, and runs [the end-to-end tests](#the-end-to-end-tests) in a real Obsidian. The required check for branch protection is `All checks`, which passes only when every other job passed. No job needs a secret, so pull requests from forks run them all.

## The integration test

`test/integration` syncs two vaults on the file system with a real Neon Teamspace, beside a teammate on its REST API. `make integration` starts a throwaway server from Neon's images, as Neon's `make e2e-images` builds them, runs the test, and removes the server and its data:

```sh
NEON_SERVER_IMAGE=neon-teamspace-server:local NEON_WEB_IMAGE=neon-teamspace-web:local make integration
```

It needs Docker. Without a server the test is skipped, so `make check` passes without one.

## The end-to-end tests

`test/e2e` runs the plugin in a real Obsidian against a throwaway Neon Teamspace, from the same images as the integration test:

```sh
NEON_SERVER_IMAGE=neon-teamspace-server:local NEON_WEB_IMAGE=neon-teamspace-web:local make e2e
```

`scripts/e2e.ts` starts Neon as `make integration` does, and beside it, in Neon's network, a Linux container from `test/e2e/Dockerfile` with a virtual display. There [WebdriverIO](https://webdriver.io) and [wdio-obsidian-service](https://github.com/jesse-r-s-hines/wdio-obsidian-service) download Obsidian from its own releases, install the build into a copy of `test/e2e/vault`, and drive it. Obsidian is never committed or put in the image: the versions downloaded, and Bun's packages, stay in the Docker volume `neon-teamspace-obsidian-e2e-cache` between runs. Once they are there, a run takes about three minutes; `make e2e-clean` removes the image and the volume. Nothing runs on the host but Docker, so it works the same on Linux and macOS, arm64 or amd64.

- The specs, in `test/e2e/specs`, each start from their own people and workspace, made over the REST API by `test/e2e/support/neon.ts`. The plugin signs in with a pasted API token, and reaches Neon through a proxy, `test/e2e/support/proxy.ts`, which can hold answers back or never give them.
- They run on the Obsidian of `minAppVersion` and on the newest, and `mobile.e2e.ts` on Obsidian's mobile emulation. `OBSIDIAN_VERSIONS` and `OBSIDIAN_MOBILE_VERSIONS` choose others, as `app/installer` pairs (an empty `OBSIDIAN_MOBILE_VERSIONS` skips the mobile run), `E2E_SPEC` runs one spec file alone, and `E2E_INSTANCES` sets how many Obsidians run at once, 3 by default.
- The test vault keeps Obsidian's settings in the main window and deleted files in its own `.trash` folder: a container has neither a second window WebdriverIO follows nor a system trash.
- `test/e2e/plugins` holds plugins installed beside this one, turned off, which `test/e2e/run.sh` builds. A spec turns `slow-open` on for a restart of Obsidian: it holds back the reads of one note, so that the editor Obsidian reopens on it stays empty for a few seconds, as it is for a moment on any start. `stamp` writes a note's front matter as Obsidian saves the note, as plugins that keep an "updated" property do; on Obsidian 1.12 and earlier, that leaves the note marked as being saved.
- Screenshots of the panel, the first sync's question and the settings go to `E2E_SCREENS`, `test/e2e/screens` by default, and one of the window as a test failed to its `failed` folder. WebdriverIO's logs, every command it sent, and Neon's go to `E2E_LOGS`, `test/e2e/logs` by default.
- A run still going after `NEON_E2E_TIMEOUT_MINUTES`, 30 by default, is stopped and fails, after Neon's logs are written and Neon is removed, as after any run.
- A test whose name starts with `bug:` shows a defect the plugin still has, and fails until it is fixed.

CI runs `make e2e` on every pull request and push, on an amd64 Ubuntu runner, against the Neon images of the version it names, by digest. Instead of the volume, it keeps Obsidian's downloads in a folder, which `NEON_E2E_CACHE_DIR` names and `actions/cache` saves under the versions `scripts/e2e-versions.ts` resolves before the run, so a new Obsidian starts a new cache. It stops a run at 15 minutes, before its step's limit of 20, where the runner would end the step with the run still going and its logs not yet written. When the job fails, its logs and screenshots are attached to the run as the artifact `e2e-<attempt>`. To run as CI does:

```sh
NEON_SERVER_IMAGE=ghcr.io/lein3000zzz/neon-teamspace-server:0.2.3 NEON_WEB_IMAGE=ghcr.io/lein3000zzz/neon-teamspace-web:0.2.3 make e2e
```

## Releases

A release is a tag naming a version: `X.Y.Z`, or `X.Y.Z-beta.N` for a beta, which BRAT installs and Obsidian's directory does not take. `make version VERSION=<version>` writes the version into `manifest.json`, `package.json` and `versions.json`, and `make release-check VERSION=<version>` checks that the three name it, as the release workflow does first. The workflow, `.github/workflows/release.yml`, then runs the checks, builds, attests the provenance of `main.js`, `manifest.json` and `styles.css`, and attaches them to a GitHub release, a beta's as a pre-release. The release's notes, from `scripts/release-notes.ts`, link the README's install steps and list the commits since the version tagged before, without merges or the commit that sets the version; `make release-notes VERSION=<version>` prints them for a tag the checkout holds. Its actions, like CI's, are pinned by commit, and a test holds every workflow to that.

## The corpus

`test/corpus` holds notes, and for each of Neon's markdown dialects, in `d1` and `d2`, what the codec sends for them, the markdown Neon gives back, and the notes pulled from it. For each case the tests check that pulling gives the note, and that pushing the pulled note gives Neon's markdown back exactly. To change a case or add one, edit its `note.md` or `source.md`, list it in `manifest.json`, and write the rest with Neon's own markdown reader and writer:

```sh
NEON_MARKDOWN_1="<command>" NEON_MARKDOWN_2="<command>" make corpus
```

Each command reads markdown on standard input and prints what a server of that dialect makes of it, with block ids, as `scripts/corpus-cases.ts` describes. Neon Teamspace keeps a corpus of its own. `make sync-corpus` copies it into `test/corpus/upstream`, and the tests then check every file its manifest lists the same way.

## Conventions

- Branches come off `dev` and go back into it through pull requests; `main` holds releases.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org): `feat`, `fix`, `docs`, `test`, `ci`, `chore`, with a scope where it helps, such as `feat(codec)`.
- Every behaviour has a test, and every fix a test that fails without it.
- UI text is in sentence case, and settings headings never say "settings".
- The panel uses Obsidian's classes and CSS variables, never colours of its own, so it follows the theme. Every control is a button with a label, and folding a section or drawing the panel again keeps the focus where it was.
- Nothing syncs, and nothing asks the server, unless the person asks: no timers, and nothing as Obsidian starts.
- `minAppVersion` is the oldest Obsidian whose API the plugin uses; the lint checks it.
