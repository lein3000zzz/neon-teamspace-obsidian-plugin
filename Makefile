# The entry point for local work: `make` lists every target. Works with GNU make 3.81 or later
# and a POSIX shell.

BUN ?= bun
# The vault folder make install-check installs the built plugin into; a throwaway one when unset.
VAULT ?=

.DEFAULT_GOAL := help

.PHONY: help
help: ## Show this help
	@awk 'BEGIN {FS = ":.*## "; print "Usage: make <target>"} /^## / {printf "\n%s\n", substr($$0, 4)} /^[a-zA-Z0-9_-]+:.*## / {printf "  \033[36m%-15s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

## Build

.PHONY: install
install: ## Install the packages bun.lock pins
	$(BUN) install --frozen-lockfile

.PHONY: build
build: ## Type-check, then bundle src/main.ts into main.js, minified
	$(BUN) run build

.PHONY: dev
dev: ## Rebuild main.js, with a source map, whenever a source file changes
	$(BUN) run dev

## Checks

.PHONY: check
check: ## Type-check, lint, check formatting and test: what CI runs before it builds
	$(BUN) run check

.PHONY: typecheck
typecheck: ## Type-check the plugin, the tests and the scripts
	$(BUN) run typecheck

.PHONY: lint
lint: ## Lint with Obsidian's rules, warnings as errors
	$(BUN) run lint

.PHONY: fmt
fmt: ## Format every file Prettier knows
	$(BUN) run format

.PHONY: fmt-check
fmt-check: ## Fail if a file needs formatting
	$(BUN) run format:check

.PHONY: test
test: ## Run the tests
	$(BUN) run test

.PHONY: install-check
install-check: build ## Install the built plugin into VAULT, or a throwaway vault folder, and check that it loads
	$(BUN) scripts/install-check.ts $(VAULT)

.PHONY: integration
integration: ## Sync two vaults with a throwaway Neon, from the images NEON_SERVER_IMAGE and NEON_WEB_IMAGE name, then remove it
	$(BUN) scripts/integration.ts

.PHONY: e2e
e2e: ## Run the plugin in a real Obsidian, on Linux in a container, against a throwaway Neon from the same images
	$(BUN) scripts/e2e.ts

.PHONY: e2e-clean
e2e-clean: ## Remove the end-to-end tests' image, and the volume of Obsidian downloads they keep
	docker image rm --force neon-teamspace-obsidian-e2e:local
	docker volume rm --force neon-teamspace-obsidian-e2e-cache

## Release

.PHONY: version
version: ## Write VERSION, X.Y.Z or X.Y.Z-beta.N, into manifest.json, package.json and versions.json
	@test -n "$(VERSION)" || { echo "Set VERSION, such as VERSION=0.1.0-beta.1" >&2; exit 2; }
	$(BUN) scripts/release.ts set $(VERSION)

.PHONY: release-check
release-check: ## Fail unless manifest.json, package.json and versions.json name VERSION, as the release workflow checks its tag
	@test -n "$(VERSION)" || { echo "Set VERSION, such as VERSION=0.1.0-beta.1" >&2; exit 2; }
	$(BUN) scripts/release.ts check $(VERSION)

.PHONY: release-notes
release-notes: ## Print the notes of the release the tag VERSION makes, as the release workflow writes them
	@test -n "$(VERSION)" || { echo "Set VERSION, such as VERSION=0.1.0-beta.1" >&2; exit 2; }
	@$(BUN) scripts/release-notes.ts $(VERSION)

## Corpus

.PHONY: sync-corpus
sync-corpus: ## Copy Neon's own round-trip corpus from a checkout: NEON_REPO, ../neon-teamspace by default, at NEON_REF, dev by default
	$(BUN) scripts/sync-corpus.ts

.PHONY: corpus
corpus: ## Write the corpus's expected files with Neon's markdown, the commands NEON_MARKDOWN_1 and NEON_MARKDOWN_2 run
	$(BUN) scripts/corpus-cases.ts
