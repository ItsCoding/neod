import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// verify.sh's power_selfcheck_result: neo-power logs "self-check: ..." or "self-check FAILED" once, about a second after it starts.
// verify may run before that line is there (install stage 90 restarts neo and neo-power with it), so a running unit that has logged
// neither line is waited for, and one that never reports is a WARN, not a pass without evidence. Cut out of verify.sh and run for real
// against systemctl, journalctl and sleep stubs.
const verify = readFileSync(
	join(import.meta.dirname, "..", "..", "install", "verify.sh"),
	"utf8",
);
function fn(name: string): string {
	const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(
		verify,
	);
	if (!m) throw new Error(`${name} is not in verify.sh`);
	return m[0];
}

const OK_LINE = "neo-power: self-check: neo device list works";
const FAILED_LINE =
	"neo-power: ERROR self-check FAILED: neo device list exited 1";

function run(opts: {
	/** The InvocationID of the unit ("" = never started). */
	invocation: string;
	active: boolean;
	/** What the journal of the current invocation holds from the start. */
	journal?: string;
	/** After this many one-second sleeps the line appears in the journal. */
	appearsAfter?: number;
	appears?: string;
	/** The journal of an older invocation (must never be seen). */
	oldJournal?: string;
	wait?: number;
}): { result: string } {
	const script = [
		`NEO_VERIFY_SELFCHECK_WAIT=${opts.wait ?? 5}`,
		`JOURNAL='${opts.journal ?? ""}'`,
		"slept=0",
		`systemctl() { case "$1" in show) echo '${opts.invocation}' ;; is-active) return ${opts.active ? 0 : 3} ;; esac; }`,
		// the match is the fourth argument, as verify.sh passes it
		`journalctl() { case "$4" in "_SYSTEMD_INVOCATION_ID=old") echo '${opts.oldJournal ?? ""}' ;; *) echo "$JOURNAL" ;; esac; }`,
		`sleep() { slept=$((slept + 1)); if [ "$slept" -eq ${opts.appearsAfter ?? -1} ]; then JOURNAL='${opts.appears ?? ""}'; fi; }`,
		fn("power_selfcheck_result"),
		"power_selfcheck_result",
	].join("\n");
	return {
		result: String(
			spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" }).stdout,
		).trim(),
	};
}

describe("power_selfcheck_result of verify.sh", () => {
	test("the success line of this start passes", () => {
		expect(
			run({ invocation: "new", active: true, journal: OK_LINE }).result,
		).toBe("ok");
	});
	test("a FAILED line of this start fails", () => {
		expect(
			run({ invocation: "new", active: true, journal: FAILED_LINE }).result,
		).toBe("failed");
	});
	test("a unit that never started this boot has nothing to check", () => {
		expect(run({ invocation: "", active: false }).result).toBe("ok");
	});
	test("a FAILED line of an older start does not count (a fixed unit that was restarted passes)", () => {
		expect(
			run({
				invocation: "new",
				active: true,
				journal: OK_LINE,
				oldJournal: FAILED_LINE,
			}).result,
		).toBe("ok");
	});
	test("a running unit that has not logged yet is waited for, and a late success line passes", () => {
		expect(
			run({
				invocation: "new",
				active: true,
				journal: "neo-power: reading the power button at /dev/input/event1",
				appearsAfter: 3,
				appears: OK_LINE,
			}).result,
		).toBe("ok");
	});
	test("a running unit whose self-check fails late fails", () => {
		expect(
			run({
				invocation: "new",
				active: true,
				appearsAfter: 2,
				appears: FAILED_LINE,
			}).result,
		).toBe("failed");
	});
	test("a running unit that never reports is pending, not passed", () => {
		expect(
			run({
				invocation: "new",
				active: true,
				journal: "neo-power: reading the power button at /dev/input/event1",
				wait: 3,
			}).result,
		).toBe("pending");
	});
	test("a unit that is not running (no power button) does not wait", () => {
		expect(
			run({
				invocation: "new",
				active: false,
				journal: "neo-power: no power button",
			}).result,
		).toBe("ok");
	});
});

describe("verify.sh around the self-check", () => {
	test("a pending self-check is a WARN and a failed one is a FAIL", () => {
		expect(verify).toContain(
			'if [ "$selfcheck" = pending ]; then\n\t\twarn_check "neo-power\'s start-up self-check has not reported yet',
		);
		expect(verify).toContain('test "$selfcheck" = ok');
	});
	test("the journal is read into a variable, not piped (no pipefail edge)", () => {
		expect(verify).not.toMatch(/journalctl[^\n]*\|\s*grep -F 'self-check/);
	});
});
