#!/bin/sh
# The state-lock script tests (tests/unit-scripts/state-lock-*.test.ts, uninstall-state-lock.test.ts) under bash 5 (review 11, I3).
#
# On a Mac /bin/bash is 3.2, where an unset variable under `set -u` ends a script through its EXIT trap with exit 0: the suites run there by
# default, and once more here under a bash 5, so that a script that dies in the middle cannot pass a test there either. The bash is
# NEO_TEST_BASH5, else the first bash 5 of /opt/homebrew/bin, /usr/local/bin, /usr/bin, /bin (on a Mac: brew install bash).
#
#   pnpm test:state-lock-bash5 [vitest arguments]
set -eu

bash5="${NEO_TEST_BASH5:-}"
if [ -z "$bash5" ]; then
	for c in /opt/homebrew/bin/bash /usr/local/bin/bash /usr/bin/bash /bin/bash; do
		[ -x "$c" ] || continue
		# shellcheck disable=SC2016 # expanded by the bash that is asked, not by this sh
		if [ "$("$c" -c 'printf "%s" "${BASH_VERSINFO[0]}"')" -ge 5 ]; then
			bash5="$c"
			break
		fi
	done
fi
if [ -z "$bash5" ]; then
	echo "no bash 5 found (on a Mac: brew install bash; or set NEO_TEST_BASH5)" >&2
	exit 1
fi
echo "state-lock script tests under $("$bash5" --version | head -n 1) ($bash5)"
# NEO_TEST_BASH_MIN: a test fails if the scripts did not really run under bash 5 (tests/unit-scripts/state-lock-guard.test.ts)
NEO_TEST_BASH="$bash5" NEO_TEST_BASH_MIN=5 exec pnpm exec vitest run --project unit \
	tests/unit-scripts/state-lock- tests/unit-scripts/uninstall-state-lock "$@"
