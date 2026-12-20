import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { ALL, args, h, PW, visit } from "./conversion-visit.js";
import { TEST_BASH, testBashMajor } from "./test-bash.js";

// An exit 0 is success only when the tool got to its end (review 11, I3). bash 3.2 (the Mac's /bin/bash) runs the EXIT trap with $? = 0 after `set -u`
// stopped a script on an unset variable; every tool of install/tools/state-lock goes through conv_exit_rc (common.sh), which turns an exit 0 without
// conv_done into 70. These tests run under TEST_BASH (bash 3.2 by default on a Mac, bash 5 with `pnpm test:state-lock-bash5`) and, for the bug itself,
// under /bin/bash.

const TOOLS = fileURLToPath(
	new URL("../../install/tools/state-lock", import.meta.url),
);
let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-guard-"));
	copyFileSync(join(TOOLS, "common.sh"), join(dir, "common.sh"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => h?.cleanup());

/** A script that dies on an unset variable in the middle of main, with the given EXIT trap. */
function broken(name: string, trap: string) {
	const f = join(dir, name);
	writeFileSync(
		f,
		[
			"#!/usr/bin/env bash",
			"set -euo pipefail",
			'. "$(dirname "$0")/common.sh"',
			trap,
			"main() {",
			"	echo started",
			'	echo "$NEO_GUARD_TEST_UNSET_VARIABLE"',
			"	echo finished",
			"	conv_done",
			"}",
			"main",
			"",
		].join("\n"),
	);
	return f;
}
const run = (bash: string, f: string) =>
	spawnSync(bash, [f], {
		encoding: "utf8",
		env: { PATH: "/usr/bin:/bin" },
	});

describe("an unset variable never ends a tool with exit 0 (review 11, I3)", () => {
	test("when the bash 5 run is asked for, the tests really run under bash 5", () => {
		const min = Number(process.env.NEO_TEST_BASH_MIN ?? "0");
		expect(testBashMajor()).toBeGreaterThanOrEqual(min);
	});

	test("the bug: under /bin/bash 3.2 an EXIT trap that passes $? on turns the death into exit 0 (only checked where /bin/bash is 3.x)", () => {
		const major = Number(
			spawnSync("/bin/bash", ["-c", 'printf "%s" "${BASH_VERSINFO[0]}"'], {
				encoding: "utf8",
			}).stdout,
		);
		const f = broken("plain.sh", "trap 'exit $?' EXIT");
		const r = run("/bin/bash", f);
		expect(r.stdout).toContain("started");
		expect(r.stdout).not.toContain("finished");
		if (major === 3) expect(r.status).toBe(0);
		else expect(r.status).not.toBe(0);
	});

	test.each([
		["/bin/bash", "/bin/bash"],
		["TEST_BASH", TEST_BASH],
	])(
		"with conv_exit_guard the same script fails under %s, and says it stopped",
		(_name, bash) => {
			const f = broken("guarded.sh", "trap conv_exit_guard EXIT");
			const r = run(bash, f);
			expect(r.stdout).not.toContain("finished");
			expect(r.status).not.toBe(0);
			if (r.status === 70) expect(r.stderr).toContain("stopped unexpectedly");
		},
	);

	test("a script that reaches conv_done ends with 0, one that exits 0 before it ends with 70", () => {
		const ok = join(dir, "ok.sh");
		writeFileSync(
			ok,
			'#!/usr/bin/env bash\nset -euo pipefail\n. "$(dirname "$0")/common.sh"\ntrap conv_exit_guard EXIT\nconv_done\n',
		);
		expect(run(TEST_BASH, ok).status).toBe(0);
		const early = join(dir, "early.sh");
		writeFileSync(
			early,
			'#!/usr/bin/env bash\nset -euo pipefail\n. "$(dirname "$0")/common.sh"\ntrap conv_exit_guard EXIT\nexit 0\n',
		);
		const r = run(TEST_BASH, early);
		expect(r.status).toBe(70);
		expect(r.stderr).toContain("stopped unexpectedly");
	});
});

describe("every tool fails when it dies in the middle (an unset variable injected into it)", () => {
	/** The harness's copy of a tool with an unset variable put in front of a line of it. */
	function inject(script: string, before: string) {
		const f = join(h.tools, script);
		const text = readFileSync(f, "utf8");
		expect(text, `${script} has the line to inject before`).toContain(before);
		writeFileSync(
			f,
			text.replace(before, `: "$NEO_GUARD_TEST_UNSET_VARIABLE"\n${before}`),
		);
	}

	test("convert.sh, at the very end of a whole conversion (after step 7)", () => {
		visit();
		inject("convert.sh", '\tconv_done\n}\n\nif [ "${BASH_SOURCE[0]}"');
		const r = h.run("convert.sh", args, ALL);
		// everything ran (the recovery key was shown), and still: not a success
		expect(r.stderr).toContain("The NUC is converted");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("NEO_GUARD_TEST_UNSET_VARIABLE");
	});

	test("rollback.sh, after the copy back", () => {
		visit();
		h.set("find-partial-kill", "/var/lib/neo");
		expect(h.run("convert.sh", args, ALL).status).not.toBe(0);
		rmSync(join(h.fx, "find-partial-kill"));
		for (const m of ["neo-staging", "neo-state"])
			rmSync(join(h.root, "dev/mapper", m), { force: true });
		writeFileSync(join(h.state, "mounts"), "");
		inject("rollback.sh", "\tstep_restore_extras\n");
		const r = h.run(
			"rollback.sh",
			[...args, "--no-state-part"],
			[PW, "rollback sda2"],
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("rollback.sh stopped");
	});

	test("prepare-usb.sh and copy.sh, phase 1", () => {
		visit();
		for (const [script, before] of [
			["prepare-usb.sh", "\tinspect_usb\n"],
			["copy.sh", "\twrite_env "],
		] as const) {
			const original = readFileSync(join(h.tools, script), "utf8");
			inject(script, before);
			const r = h.run(
				"prepare-usb.sh",
				["--usb", "/dev/sdb", "--refresh"],
				[PW, "stop neo"],
			);
			expect(r.status, `${script}: ${r.stderr}`).not.toBe(0);
			writeFileSync(join(h.tools, script), original);
			for (const m of ["neo-staging"])
				rmSync(join(h.root, "dev/mapper", m), { force: true });
			writeFileSync(join(h.state, "mounts"), "");
		}
	});

	test("wire-root.sh and manifest.sh", () => {
		visit();
		inject("manifest.sh", '\tcase "$cmd" in\n\tbuild)');
		let r = h.run("manifest.sh", [
			"build",
			"--base",
			h.root,
			"--list",
			join(h.install, "state-lock/binds.list"),
		]);
		expect(r.status).not.toBe(0);
		inject(
			"wire-root.sh",
			'\tconv_say "the lockout check passes against the root"',
		);
		r = h.run("wire-root.sh", [
			"--check-only",
			"--root",
			h.root,
			"--install-dir",
			h.install,
			"--login",
			"user",
		]);
		expect(r.status).not.toBe(0);
	});
});
