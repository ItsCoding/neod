import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// The password prompts of the install tools (install/tools/state-lock/common.sh: the system move, convert.sh, rollback.sh, prepare-usb.sh): the
// terminal's echo is off from before the first prompt until after the last. `read -s` alone turns it off only once the read has started, after the
// prompt is out, and on again between the two prompts of a new password.

const COMMON = join(process.cwd(), "install/tools/state-lock/common.sh");
const PASSWORD = "test-password-1234";

/** Runs the snippet on a pretended terminal; the changes of the terminal's mode go to stderr, between the prompts. */
function run(snippet: string, input = "") {
	const script = [
		"set -euo pipefail",
		`. "${COMMON}"`,
		"conv_is_tty() { true; }",
		'stty() { if [ "$1" = -g ]; then echo saved-mode; else printf "<stty %s>" "$*" >&2; fi; }',
		snippet,
	].join("\n");
	const r = spawnSync(TEST_BASH, ["-c", script], {
		encoding: "utf8",
		input,
		env: { PATH: "/usr/bin:/bin" },
	});
	return { status: r.status, signal: r.signal, err: r.stderr };
}

const OFF = "<stty -echo>";
const ON = "<stty saved-mode>";

describe("typed passwords: no echo from before the first prompt until after the last", () => {
	test("a new password, asked twice", () => {
		const r = run("conv_ask_new_password", `${PASSWORD}\n${PASSWORD}\n`);
		expect(r.status, r.err).toBe(0);
		expect(r.err).toMatch(
			new RegExp(
				`^${OFF}New password for the encrypted state [^<]*: \nAgain: \n${ON}$`,
			),
		);
	});

	test("one password", () => {
		const r = run('conv_ask_password "Password: "', `${PASSWORD}\n`);
		expect(r.status, r.err).toBe(0);
		expect(r.err).toBe(`${OFF}Password: \n${ON}`);
	});

	test("a refused entry and a signal put the terminal back", () => {
		const short = run("conv_ask_new_password", "short\n");
		expect(short.status).toBe(1);
		expect(short.err).toContain("shorter than");
		expect(short.err.endsWith(ON)).toBe(true);
		const ended = run('conv_ask_password "Password: "');
		expect(ended.status).toBe(1);
		expect(ended.err.endsWith(ON)).toBe(true);
		// Ctrl-C while the script waits for the answer
		const interrupted = run('conv_echo_off\nkill -INT "$$"\necho went-on >&2');
		expect(interrupted.signal).toBe("SIGINT");
		expect(interrupted.err).toBe(`${OFF}${ON}`);
	});

	test("an input that is no terminal is left alone", () => {
		const r = run(
			'conv_is_tty() { false; }\nconv_ask_password "Password: "',
			`${PASSWORD}\n`,
		);
		expect(r.status, r.err).toBe(0);
		expect(r.err).toBe("Password: ");
	});
});
