import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// Review M5, I3: a proof of the two-disk QEMU scenarios fails when a check it has to print is missing, and each gate passes only on what it claims.
// The scenarios run real guests; here their functions run against stand-ins.

const QEMU = join(
	import.meta.dirname,
	"..",
	"..",
	"install",
	"tools",
	"system-move",
	"qemu",
);
const CI = join(QEMU, "ci");
const read = (rel: string) => readFileSync(join(QEMU, rel), "utf8");
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function folder(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), `neo-${name}-`));
	dirs.push(dir);
	return dir;
}
function program(dir: string, name: string, body: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(dir, name), 0o755);
}
/** A shell function of a scenario file, as it is written there. */
function fn(file: string, name: string): string {
	const src = read(file);
	const found =
		new RegExp(`^${name}\\(\\) \\{.*\\}$`, "m").exec(src)?.[0] ??
		new RegExp(`^${name}\\(\\) \\{.*\\n[\\s\\S]*?^\\}$`, "m").exec(src)?.[0];
	if (!found) throw new Error(`no function ${name} in ${file}`);
	return found;
}
/** The log and the CHECK helpers the scenarios use, with a log file of the test's own. */
function helpers(dir: string): string {
	return [
		"set -euo pipefail",
		`LOG="${join(dir, "log")}"; : >"$LOG"`,
		"redact() { cat; }",
		fn("scenarios.sh", "out"),
		...["c_pass", "c_fail", "c_info", "c_expect", "log_mark", "log_since"].map(
			(n) => fn("plain.sh", n),
		),
		fn("plain.sh", "refused_only_for"),
	].join("\n");
}
function bash(script: string, env: Record<string, string> = {}) {
	const r = spawnSync(TEST_BASH, ["-c", script], {
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
	return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("ci/expect.sh: every listed check has to be there as a PASS line of its own", () => {
	function expectChecks(list: string, log: string, scenario = "x1") {
		const dir = folder("expect");
		writeFileSync(join(dir, "list"), list);
		writeFileSync(join(dir, "log"), log);
		return spawnSync(
			TEST_BASH,
			[join(CI, "expect.sh"), scenario, join(dir, "log"), join(dir, "list")],
			{ encoding: "utf8" },
		);
	}
	const LIST = "x1 X1 the first\nx1 X1 the second [(]b[)]\n";

	test("all there: nothing is printed", () => {
		const r = expectChecks(
			LIST,
			"noise\nCHECK PASS X1 the second (b)\nCHECK PASS X1 the first thing\n",
		);
		expect(r.stdout).toBe("");
		expect(r.status).toBe(0);
	});

	test.each([
		["missing", "CHECK PASS X1 the first\n"],
		[
			"the other one twice",
			"CHECK PASS X1 the first\nCHECK PASS X1 the first\n",
		],
		["only said", "CHECK PASS X1 the first\nCHECK INFO X1 the second (b)\n"],
		["failed", "CHECK PASS X1 the first\nCHECK FAIL X1 the second (b)\n"],
		["another item", "CHECK PASS X1 the first\nCHECK PASS X2 the second (b)\n"],
		[
			"glued behind other output",
			'CHECK PASS X1 the first\n{"a":1}CHECK PASS X1 the second (b)\n',
		],
	])("a check that is %s is a failure that names it", (_, log) => {
		const r = expectChecks(LIST, log);
		expect(r.status).toBe(1);
		expect(r.stdout).toContain(
			"CHECK FAIL x1 a check that has to pass is missing: X1 /the second [(]b[)]/",
		);
	});

	test("an entry written twice needs two lines, a set counts every time it is used", () => {
		const list = "set s one\nx1 use s X1\nx1 use s X1\n";
		expect(expectChecks(list, "CHECK PASS X1 one\n").status).toBe(1);
		expect(
			expectChecks(list, "CHECK PASS X1 one\nCHECK PASS X1 one\n").status,
		).toBe(0);
	});

	test("a scenario the list does not know is a failure", () => {
		const r = expectChecks(LIST, "CHECK PASS X1 the first\n", "x2");
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("no list of expected checks");
	});

	test("every scenario of groups.txt has a list, and so have the base and the step that puts the tool into the guest", () => {
		const scenarios = read("ci/groups.txt")
			.split("\n")
			.filter((l) => l && !l.startsWith("#"))
			.flatMap((l) => l.split(": ")[1].split(" "));
		const empty = join(folder("expect"), "empty");
		writeFileSync(empty, "");
		for (const s of [...scenarios, "base", "sync-tool"]) {
			const r = spawnSync(TEST_BASH, [join(CI, "expect.sh"), s, empty], {
				encoding: "utf8",
			});
			expect(r.stderr, s).toBe("");
			expect(r.stdout, s).toContain("is missing: ");
			expect(r.stdout, s).not.toContain("no list of expected checks");
			expect(r.stdout, s).not.toContain("a set it does not define");
		}
	});
});

describe("ci-run.sh applies the list after each scenario", () => {
	function run(scenarioBody: string) {
		const dir = folder("cirun");
		const qemu = join(dir, "system-move", "qemu");
		cpSync(CI, join(qemu, "ci"), { recursive: true });
		writeFileSync(
			join(qemu, "ci", "expected.txt"),
			"sync-tool TOOL ok\nx1 X1 the claim\n",
		);
		program(
			qemu,
			"scenarios.sh",
			`case "$1" in sync-tool) echo "CHECK PASS TOOL ok" ;; status) ;; x1) ${scenarioBody} ;; esac`,
		);
		mkdirSync(join(dir, "state-lock", "qemu"), { recursive: true });
		writeFileSync(
			join(dir, "state-lock", "qemu", "lib.sh"),
			`qc_accel_name() { echo none; }\nQC="${join(dir, "qc")}"\n`,
		);
		const bin = join(dir, "bin");
		program(bin, "nproc", "echo 1");
		program(bin, "free", "echo 'Mem: 1'");
		program(bin, "df", "printf 'Avail\\n100G\\n'");
		program(bin, "timeout", 'shift 2; exec "$@"');
		const results = join(dir, "results");
		const r = spawnSync(TEST_BASH, [join(qemu, "ci", "ci-run.sh"), "x1"], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${bin}:${process.env.PATH}`,
				NEO_M5_RESULTS: results,
				NEO_QEMU_CACHE: join(dir, "qc"),
				GITHUB_STEP_SUMMARY: "",
			},
		});
		return {
			status: r.status,
			out: readFileSync(join(results, "logs", "x1.out"), "utf8"),
		};
	}

	test("a scenario that ends well and says nothing fails the job", () => {
		const r = run("exit 0");
		expect(r.status).toBe(1);
		expect(r.out).toContain(
			"CHECK FAIL x1 a check that has to pass is missing",
		);
	});

	test("with every listed check the job passes", () => {
		const r = run("echo 'CHECK PASS X1 the claim holds'");
		expect(r.out).not.toContain("CHECK FAIL");
		expect(r.status).toBe(0);
	});
});

describe("out: a CHECK line never ends up behind other output", () => {
	test("output without a newline is ended", () => {
		const dir = folder("out");
		const r = bash(
			`${helpers(dir)}\nprintf '{"state":"locked"}' | head -c 100 | out\nc_pass X1 "seen"`,
		);
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(join(dir, "log"), "utf8")).toContain(
			'{"state":"locked"}\nCHECK PASS X1 seen\n',
		);
		expect(r.stdout).toContain("\nCHECK PASS X1 seen\n");
	});
});

describe("gcheck: a guest script that dies or says nothing is a failed check", () => {
	function gcheck(gs: string) {
		const dir = folder("gcheck");
		return bash(
			`${helpers(dir)}\ngs() { ${gs}; }\n${fn("scenarios.sh", "gcheck")}\ngcheck /x/some.sh X1 && echo GOOD || echo BAD`,
		);
	}

	test("a script whose ssh dropped after a PASS line", () => {
		const r = gcheck("echo 'CHECK PASS X1 one'; return 255");
		expect(r.stdout).toContain("BAD");
		expect(r.stdout).toContain(
			"CHECK FAIL harness some.sh X1 ended with status 255",
		);
	});

	test("a script that printed no CHECK line", () => {
		const r = gcheck("echo nothing");
		expect(r.stdout).toContain("BAD");
		expect(r.stdout).toContain("printed no CHECK line");
	});

	test("a script that ran to its end", () => {
		const r = gcheck("echo 'CHECK PASS X1 one'");
		expect(r.stdout).toContain("GOOD");
		expect(r.stdout).not.toContain("CHECK FAIL");
	});
});

describe("run_cut: a power cut counts only when it landed in the step it names", () => {
	function cut(command: string, delay = 1) {
		const dir = folder("cut");
		return bash(
			[
				helpers(dir),
				"m5_say() { printf '==> %s\\n' \"$*\"; }",
				"power_cut() { :; }",
				fn("scenarios.sh", "run_cut"),
				`tool() { ${command}; }`,
				`run_cut 'step 2: x' ${delay} tool && echo GOOD || echo BAD`,
			].join("\n"),
		);
	}

	test("the command was interrupted in the step", () => {
		const r = cut("echo '==> step 2: x' | out; sleep 6; return 255");
		expect(r.stdout).toContain(
			"CHECK PASS CUT the power went while 'step 2: x' ran (+1 s)",
		);
		expect(r.stdout).toContain("GOOD");
	});

	test("the command had ended before the power went (P2: a plain prepare takes a second)", () => {
		const r = cut("echo '==> step 2: x' | out");
		expect(r.stdout).toContain("nothing was cut");
		expect(r.stdout).toContain("BAD");
		expect(r.stdout).not.toContain("CHECK PASS");
	});

	test("the command failed by itself during the delay: the cut that follows hits nothing", () => {
		const r = cut("echo '==> step 2: x' | out; sleep 3; return 1", 5);
		expect(r.stdout).toContain("nothing was cut");
		expect(r.stdout).toContain("BAD");
		expect(r.stdout).not.toContain("CHECK PASS");
	});

	test("a later step had begun", () => {
		const r = cut(
			"echo '==> step 2: x' | out; echo '==> step 3: y' | out; sleep 6; return 255",
		);
		expect(r.stdout).toContain("a later one had begun: ==> step 3: y");
		expect(r.stdout).toContain("BAD");
		expect(r.stdout).not.toContain("CHECK PASS");
	});
});

describe("guest/hold.sh makes one call of a program wait", () => {
	test("the second call with the word, once; every call reaches the real program", () => {
		const dir = folder("hold");
		const shim = join(dir, "shim");
		const real = join(dir, "real");
		mkdirSync(shim);
		program(real, "tool", `echo "real $*" >>"${join(dir, "calls")}"`);
		program(real, "sleep", `echo "held $1" >>"${join(dir, "calls")}"`);
		const install = spawnSync(
			TEST_BASH,
			[join(QEMU, "guest", "hold.sh"), "X1", "tool", "after", "--w", "2"],
			{
				encoding: "utf8",
				env: {
					...process.env,
					M5_SHIM_DIR: shim,
					M5_HOLD_FILE: join(dir, "flag"),
					M5_REAL_PATH: `${real}:/usr/bin:/bin`,
					M5_HOLD_S: "7",
				},
			},
		);
		expect(install.status, install.stderr).toBe(0);
		expect(install.stdout).toContain("CHECK INFO");
		const call = (...args: string[]) =>
			spawnSync(join(shim, "tool"), args, {
				env: { ...process.env, PATH: `${real}:${process.env.PATH}` },
			}).status;
		for (const args of [["--w", "a"], ["b"], ["--w", "c"], ["--w", "d"]])
			expect(call(...args)).toBe(0);
		expect(readFileSync(join(dir, "calls"), "utf8")).toBe(
			"real --w a\nreal b\nreal --w c\nheld 7\nreal --w d\n",
		);
	});
});

describe("guest/hold.sh: the shim does not outlive its use (a cut can come before ext4 wrote it, and an empty program answers 0)", () => {
	test("it is synced when it is written, and `off` removes it", () => {
		const dir = folder("hold-off");
		const shim = join(dir, "shim");
		const real = join(dir, "real");
		mkdirSync(shim);
		program(
			real,
			"sync",
			`[ -s "${join(shim, "tool")}" ] && echo synced >>"${join(dir, "calls")}"`,
		);
		const hold = (when: string) =>
			spawnSync(
				TEST_BASH,
				[join(QEMU, "guest", "hold.sh"), "X1", "tool", when],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${real}:${process.env.PATH}`,
						M5_SHIM_DIR: shim,
						M5_HOLD_FILE: join(dir, "flag"),
					},
				},
			);
		expect(hold("before").status).toBe(0);
		expect(readFileSync(join(dir, "calls"), "utf8")).toBe("synced\n");
		const off = hold("off");
		expect(off.status, off.stderr).toBe(0);
		expect(off.stdout).toContain("CHECK INFO");
		expect(existsSync(join(shim, "tool"))).toBe(false);
		expect(existsSync(join(dir, "flag"))).toBe(false);
	});
});

describe("G5 passes only on the refusal of the leak check", () => {
	function e7(first: string) {
		const dir = folder("g5");
		return bash(
			[
				helpers(dir),
				"CANARY=x; GUEST=/x; DISKS=/x; n=0",
				"start_log() { :; }; need_enc() { :; }; cmd_restore() { :; }; stop_vms() { :; }",
				// the plant and the other guest scripts pass; what follows the second cut-over is not this test's
				'gcheck() { echo "CHECK PASS stand-in $1"; }',
				"move_path() { echo /x/move.sh; }",
				"mvq() { echo '==> next: move.sh copy (again, as often as you like), or move.sh cutover' | out; }",
				"g() { echo end; }",
				"qc_accel_name() { echo none; }",
				`flow_cutover() { n=$((n + 1)); if [ "$n" = 1 ]; then echo "${first}" | out; return 1; fi; return 7; }`,
				fn("gates.sh", "cmd_e7"),
				"cmd_e7 || true",
			].join("\n"),
		);
	}

	test.each([
		"refusing: the checks found problems (above). Nothing was stopped or changed.",
		"refusing: neo-preboot pin found no kernel image that passed its check",
	])("another refusal is no proof: %s", (line) => {
		const r = e7(line);
		expect(r.stdout).toContain(
			"CHECK FAIL G5 the cut-over did not stop on a token",
		);
		expect(r.stdout).not.toContain("CHECK PASS G5 the leak check found");
	});

	test("the leak check's own refusal is", () => {
		const r = e7(
			"refusing: LEAK: the canary is in the reserve at the end of /dev/nvme0n1. The old disk is unchanged.",
		);
		expect(r.stdout).toContain("CHECK PASS G5 the leak check found the token");
		expect(r.stdout).toContain(
			"CHECK PASS G5 after the refusal the record says copied",
		);
		expect(r.stdout).toContain(
			"CHECK PASS G5 after the refusal no mount of the move is left",
		);
	});
});

describe("refused_only_for: a refusal for another reason as well is no proof (G6, P12)", () => {
	const only = "^problem: the old root is full: ";
	function refused(lines: string) {
		const dir = folder("only");
		return bash(
			`${helpers(dir)}\nprintf '${lines}' | out\nrefused_only_for '${only}' '${only}' 0 && echo GOOD || echo BAD`,
		).stdout;
	}

	test("the one reason", () => {
		expect(refused("problem: the old root is full: free 1 GiB\\n")).toContain(
			"GOOD",
		);
	});
	test("another problem beside it, or none of it", () => {
		expect(
			refused(
				"problem: the old root is full: x\\nproblem: / is on /dev/sdb2\\n",
			),
		).toContain("BAD");
		expect(refused("problem: not enough free space\\n")).toContain("BAD");
	});
});

describe("G8: an unlock that did not happen is no time to compare", () => {
	function g8(answer: string, sshReady: number) {
		const dir = folder("g8");
		program(dir, "unlock-page.sh", `echo '${answer}'`);
		return bash(
			[
				helpers(dir),
				`QC="${dir}"; GUEST="${dir}"; mkdir -p "$QC/run"`,
				"start_log() { :; }; need_enc() { :; }; cmd_restore() { :; }; stop_vms() { :; }; qc_accel_name() { echo none; }",
				`wait_ssh() { return ${sshReady}; }`,
				fn("gates.sh", "g8_unlock_time"),
				fn("gates.sh", "cmd_g8"),
				// only the unlock without a session is looked at here
				"cmd_g8 || true",
			].join("\n"),
		).stdout;
	}

	test.each([
		["refused", '{"result":"wrong"}', 0],
		["no ssh afterwards", '{"result":"opened"}', 1],
	])("%s", (_, answer, ssh) => {
		const out = g8(answer, ssh);
		expect(out).toContain("CHECK FAIL G8 the unlock without a session");
		expect(out).not.toContain("CHECK PASS");
	});
});

describe("console_check: no password on the console, and the log that says so is the right one", () => {
	function check(serial: string | null) {
		const dir = folder("console");
		writeFileSync(join(dir, "pw"), "the disk password\n");
		if (serial !== null) writeFileSync(join(dir, "serial.log"), serial);
		return bash(
			`${helpers(dir)}\nM5_PW_FILE="${join(dir, "pw")}"\nserial_log() { echo "${join(dir, "serial.log")}"; }\n${fn("scenarios.sh", "console_check")}\nconsole_check E6`,
		).stdout;
	}
	const PROMPT = "neod is locked. Password or recovery key: ";

	test("the prompt and no password", () => {
		expect(check(`boot\n${PROMPT}\nOpened.\n`)).toContain("CHECK PASS E6");
	});
	test.each([
		["no log at all", null],
		["a log without the prompt", "boot\n"],
		["the echoed password", `${PROMPT}the disk password\n`],
	])("%s is a failure", (_, serial) => {
		const out = check(serial);
		expect(out).toContain("CHECK FAIL E6");
		expect(out).not.toContain("CHECK PASS");
	});
});

describe("build-base.sh caches no base from a step with a failed check", () => {
	test.each([
		["CHECK PASS prep fine", 0],
		["CHECK FAIL prep the VM secretvm does not run", 1],
	])("%s", (line, status) => {
		const dir = folder("base");
		const step = /^step\(\) \{[\s\S]*?^\}$/m.exec(
			read("ci/build-base.sh"),
		)?.[0];
		const r = bash(
			`set -euo pipefail\nNEO_M5_RESULTS="${dir}"; mkdir -p "$NEO_M5_RESULTS/logs"; SQ=/x\ntimeout() { shift 2; "$@"; }\nqc_accel_name() { echo none; }\n${step}\nstep prep echo '${line}'\necho went-on`,
		);
		expect(r.status).toBe(status);
		expect(r.stdout.includes("went-on")).toBe(status === 0);
	});
});

describe("name-scan.sh: a dd that fails is no clean scan", () => {
	test("the reserve scan says that it proves nothing", () => {
		const dir = folder("scan");
		const bin = join(dir, "bin");
		program(bin, "dd", "exit 1");
		const scan = /^scan\(\) \{[\s\S]*?^\}$/m.exec(
			read("guest/name-scan.sh"),
		)?.[0];
		const r = bash(
			`set -u\nitem=E7 token=x\npass() { echo "PASS $2"; }\nfail() { echo "FAIL $2"; }\n${scan}\nscan "the reserve" /dev/null 0 100`,
			{ PATH: `${bin}:${process.env.PATH}` },
		);
		expect(r.stdout).toContain("FAIL scan of the reserve failed (dd)");
		expect(r.stdout).not.toContain("PASS");
	});
});

test("guest/g13.sh swaps the file behind the link that stage 80 makes, not the link", () => {
	const code = read("guest/g13.sh");
	expect(code).toContain('real="$(readlink -f "$PB")"');
	expect(code).not.toContain('cp "$FAIL" "$PB"');
});
