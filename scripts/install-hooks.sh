#!/bin/sh
# Turns on the repository's git hooks (scripts/hooks/): `git config core.hooksPath scripts/hooks`.
# Run it once per clone (the setting lives in the repository's own .git/config and is shared by its worktrees):
#   sh scripts/install-hooks.sh
# Today there is one hook, pre-push: it refuses a push that carries a personal value (see the header of scripts/hooks/pre-push).
set -eu

top="$(git rev-parse --show-toplevel)"
cd "$top"
chmod +x scripts/hooks/*
git config core.hooksPath scripts/hooks
echo "git hooks enabled: core.hooksPath = scripts/hooks"
if [ ! -f publish/personal-patterns.local.txt ]; then
	echo "note: publish/personal-patterns.local.txt is missing, so pre-push will warn and not check anything."
	echo "      Copy publish/personal-patterns.example.txt there and replace the examples."
fi
