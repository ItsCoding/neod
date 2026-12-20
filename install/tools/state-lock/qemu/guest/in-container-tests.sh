#!/bin/bash
# Runs inside the node:26-trixie container (linux-bash52.sh). /src is the worktree, read only. The tests run as the unprivileged user "node": several of them
# check that a tool refuses to run as anything but root, so a root run fails them for the wrong reason. The stand-in tests also call sqlite3, getfattr,
# rsync and openssl for real.
set -euo pipefail
apt-get update -qq >/dev/null
apt-get install -y -qq sqlite3 attr acl rsync openssl shellcheck >/dev/null
mkdir /work
cd /src
tar cf - --exclude=node_modules --exclude=dist-release --exclude=.git --exclude=.live-build --exclude='*.iso' . | tar xf - -C /work
cd /work
chown -R node:node /work
echo "bash: $(bash --version | head -n 1)"
corepack enable
runuser -u node -- env HOME=/home/node pnpm install --frozen-lockfile --ignore-scripts >/tmp/pnpm-install.log 2>&1 || { tail -20 /tmp/pnpm-install.log; exit 1; }
runuser -u node -- env HOME=/home/node NEO_TEST_BASH=/bin/bash NEO_TEST_BASH_MIN=5 pnpm exec vitest run --project unit tests/unit-scripts/state-lock- tests/unit-scripts/uninstall-state-lock 2>&1 | grep -vE '^\+ ' | tail -40
