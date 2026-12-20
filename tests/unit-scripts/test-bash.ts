import { spawnSync } from "node:child_process";

/**
 * The bash the state-lock script tests run the scripts with: `NEO_TEST_BASH`, by default /bin/bash (3.2 on a Mac, 5.x on Linux).
 *
 * Under bash 3.2 an unset variable under `set -u` ends a script through its EXIT trap with `$?` = 0 (review 11, I3): a test that only checks for
 * exit 0 could pass for a script that died in the middle. The tools guard against it themselves (common.sh, conv_exit_rc), and the suites also run
 * under bash 5: `pnpm test:state-lock-bash5` (scripts/test-state-lock-bash5.sh) sets `NEO_TEST_BASH` to a bash 5 and `NEO_TEST_BASH_MIN=5`.
 */
export const TEST_BASH = process.env.NEO_TEST_BASH || "/bin/bash";

/** The major version of TEST_BASH (3, 4, 5, ...). */
export function testBashMajor(): number {
	const r = spawnSync(TEST_BASH, ["-c", 'printf "%s" "${BASH_VERSINFO[0]}"'], {
		encoding: "utf8",
	});
	return Number(r.stdout);
}
