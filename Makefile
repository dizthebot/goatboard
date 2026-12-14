.PHONY: help install dev start build test coverage lint fmt typecheck check check-secrets audit clean hooks hooks-uninstall tools setup

# Development tools, pinned to the versions .github/workflows use
TRUFFLEHOG_VERSION := v3.100.1
TOOLS_BIN ?= $(HOME)/.local/bin

# Default target
all: check

## help: Show this help message
help:
	@echo "Usage: make [target]"
	@echo ""
	@echo "Targets:"
	@grep -E '^## ' $(MAKEFILE_LIST) | sed 's/## /  /'

## install: Install dependencies (root and web/) from the lockfiles
install:
	npm ci

## dev: Run the API (:7777) and the UI with hot reload (:5173)
dev:
	npm run dev

## start: Build the UI and serve everything on http://localhost:7777
start:
	npm start

## build: Build the UI into web/dist
build:
	npm run build

## test: Run the tests
test:
	npm test

## coverage: Run the tests with a coverage report
coverage:
	npm run test:coverage

## lint: Lint and check formatting (Biome), as CI does
lint:
	npm run lint

## fmt: Format the code and apply safe lint fixes (Biome)
fmt:
	npm run fmt

## typecheck: Type-check the server and the UI
typecheck:
	npm run typecheck

## audit: Look for known vulnerabilities in the dependencies
audit:
	npm audit --audit-level=high
	npm --prefix web audit --audit-level=high

## check: Run every pre-commit check on the working tree
check: check-secrets lint typecheck test build
	@echo ""
	@echo "All checks passed!"

## check-secrets: Scan the files git would commit for secrets
check-secrets:
	@./.githooks/check-secrets.sh

## clean: Remove build output, logs and agent worktrees (keeps board.db)
clean:
	rm -rf web/dist logs workspaces .worktrees
	@echo "board.db is kept; delete it yourself to start from an empty board."
	@echo "Run 'git worktree prune' in the repositories the agents worked on."

## hooks: Install git hooks
hooks:
	@echo "Installing git hooks..."
	@git config core.hooksPath .githooks
	@echo "Git hooks installed. Pre-commit checks are now enabled."

## hooks-uninstall: Uninstall git hooks
hooks-uninstall:
	@echo "Uninstalling git hooks..."
	@git config --unset core.hooksPath
	@echo "Git hooks uninstalled."

# trufflehog's install script checks the archive against the checksums published in the same release: this
# catches a corrupt download, not a tampered release. CI uses the action pinned by commit instead.
## tools: Install the pinned trufflehog into TOOLS_BIN (default ~/.local/bin)
tools:
	@mkdir -p "$(TOOLS_BIN)"
	@script=$$(curl -sSfL https://raw.githubusercontent.com/trufflesecurity/trufflehog/$(TRUFFLEHOG_VERSION)/scripts/install.sh) && \
		printf '%s\n' "$$script" | sh -s -- -b "$(TOOLS_BIN)" $(TRUFFLEHOG_VERSION)
	@command -v shellcheck >/dev/null || echo "Optional: install shellcheck (brew install shellcheck) to lint the hooks locally."
	@echo "Installed into $(TOOLS_BIN). Run 'make hooks' to enable pre-commit checks."

## setup: Complete development setup (dependencies + tools + hooks)
setup: install tools hooks
	@echo ""
	@echo "Development environment ready!"
