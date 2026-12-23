import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
	HWCHECK_TOOLS,
	HWCHECK_UNIT,
} from "../../apps/server/src/helper/hwcheck.js";
import { FIXED } from "../../apps/server/src/helper/limits.js";

// The unit neo-hwcheck.service runs a fixed script as root, outside the helper's sandbox. Its command lines are fixed here and the
// installer puts the script, the unit and the folder in place; the helper's sandbox lists the folder it writes the request to.

const here = (path: string) =>
	fileURLToPath(new URL(`../../install/${path}`, import.meta.url));
const read = (path: string) => readFileSync(here(path), "utf8");
const unit = read("units/neo-hwcheck.service");
const lines = unit
	.split("\n")
	.filter((l) => !l.startsWith("#") && l.trim() !== "");

describe("neo-hwcheck.service", () => {
	test("is the unit the helper starts", () => {
		expect(HWCHECK_UNIT).toBe("neo-hwcheck.service");
	});

	test("no [Install] (nothing starts it at boot), no variable or shell in a command", () => {
		expect(unit).not.toMatch(/^\[Install\]/m);
		const execs = lines.filter((l) => l.startsWith("Exec"));
		expect(execs).toEqual([
			"ExecStart=/usr/share/neo/hwcheck/run.sh run",
			"ExecStop=/usr/share/neo/hwcheck/run.sh stop",
			"ExecStopPost=/usr/share/neo/hwcheck/run.sh cleanup",
		]);
		for (const line of lines.filter((l) => !l.startsWith("Description")))
			expect(line).not.toMatch(/%[a-zA-Z]|\$\{?[A-Za-z]/);
		expect(unit).not.toMatch(/EnvironmentFile=/);
	});

	test("runs with low priority and is the first thing the kernel stops when memory runs out", () => {
		expect(unit).toMatch(/^Nice=19$/m);
		expect(unit).toMatch(/^IOSchedulingClass=best-effort$/m);
		expect(unit).toMatch(/^IOSchedulingPriority=7$/m);
		expect(unit).toMatch(/^OOMScoreAdjust=1000$/m);
		// memtester locks the memory it tests
		expect(unit).toMatch(/^LimitMEMLOCK=infinity$/m);
	});

	test("stopping it signals the script alone, so a cancel cannot cut dpkg in half, and leaves time for an installation to end", () => {
		// control-group would send TERM to apt and dpkg as well
		expect(unit).toMatch(/^KillMode=mixed$/m);
		expect(unit).not.toMatch(/^KillMode=control-group$/m);
		expect(unit).toMatch(/^TimeoutStopSec=(\d+)$/m);
		expect(
			Number(/^TimeoutStopSec=(\d+)$/m.exec(unit)?.[1]),
		).toBeGreaterThanOrEqual(1200);
	});

	test("a stop sends the TERM again (ExecStop): simple, not oneshot, because systemd does not run ExecStop of a oneshot unit that is still starting", () => {
		expect(unit).toMatch(/^Type=simple$/m);
		expect(unit).not.toMatch(/^Type=oneshot$/m);
		expect(unit).toMatch(
			/^ExecStop=\/usr\/share\/neo\/hwcheck\/run\.sh stop$/m,
		);
	});

	test("has no start timeout: a full test of a big disk takes more than twelve hours", () => {
		expect(unit).toMatch(/^TimeoutStartSec=infinity$/m);
		expect(unit).not.toMatch(/^TimeoutStartSec=\d+h?$/m);
	});

	test("its files are private to root", () => {
		expect(unit).toMatch(/^UMask=0077$/m);
	});
});

describe("neo-hwcheck-boot.service", () => {
	const boot = read("units/neo-hwcheck-boot.service");

	test("runs at every boot, before a check can start, and only the boot cleanup of the script", () => {
		expect(boot).toMatch(/^Type=oneshot$/m);
		expect(boot).toMatch(/^Before=neo-hwcheck\.service$/m);
		expect(boot).toMatch(/^WantedBy=multi-user\.target$/m);
		expect(boot.split("\n").filter((l) => l.startsWith("Exec"))).toEqual([
			"ExecStart=/usr/share/neo/hwcheck/run.sh boot-cleanup",
		]);
	});

	test("is on the readable root for the state lock, installed and enabled by stage 78, shipped, verified and removed again", () => {
		expect(read("state-lock/readable-root.list")).toMatch(
			/^neo-hwcheck-boot\.service$/m,
		);
		const stage = read("stages/78-update.sh");
		expect(stage).toContain("$HERE/units/neo-hwcheck-boot.service");
		expect(stage).toContain(
			"systemctl enable --quiet neo-hwcheck-boot.service",
		);
		expect(read("release/verify-tarball.sh")).toContain(
			"install/units/neo-hwcheck-boot.service",
		);
		expect(read("verify.sh")).toContain("neo-hwcheck-boot.service");
		expect(read("uninstall.sh")).toContain("neo-hwcheck-boot.service");
	});
});

describe("the installer and the helper's sandbox", () => {
	test("stage 78 installs the unit, the script (0755 root) and the folder (0755 root)", () => {
		const stage = read("stages/78-update.sh");
		expect(stage).toContain("$HERE/hwcheck/run.sh");
		expect(stage).toContain("$HERE/units/neo-hwcheck.service");
		expect(stage).toContain(
			'install -m 0755 -o root -g root "$HERE/hwcheck/run.sh"',
		);
		expect(stage).toContain(
			'install -d -m 0755 -o root -g root "$NEO_HWCHECK_DIR"',
		);
		expect(stage).toContain("/var/lib/neo-hwcheck");
		expect(stage).toContain("/usr/share/neo/hwcheck");
	});

	test("the helper's folder is the one the installer makes, and its ReadWritePaths names it", () => {
		expect(FIXED.hwcheckDir).toBe("/var/lib/neo-hwcheck");
		const helperUnit = read("units/neo-helper.service");
		const rw =
			helperUnit.split("\n").find((l) => l.startsWith("ReadWritePaths=")) ?? "";
		expect(rw.split(/[= ]/)).toContain("-/var/lib/neo-hwcheck");
	});

	test("the release lists the script and the unit, the uninstaller removes them, verify checks them", () => {
		const tarball = read("release/verify-tarball.sh");
		expect(tarball).toContain("install/hwcheck/run.sh");
		expect(tarball).toContain("install/units/neo-hwcheck.service");
		expect(read("uninstall.sh")).toContain("/var/lib/neo-hwcheck");
		expect(read("verify.sh")).toContain("hwcheck_is_roots");
	});

	test("the four tools are where the Debian packages put them", () => {
		expect(Object.values(HWCHECK_TOOLS).sort()).toEqual([
			"/usr/bin/fio",
			"/usr/bin/sysbench",
			"/usr/sbin/memtester",
			"/usr/sbin/smartctl",
		]);
	});

	test("the script reads its test overrides only from a file with the marker", () => {
		const script = read("hwcheck/run.sh");
		expect(script).toContain("neo-hwcheck-test-only");
		expect(script).not.toMatch(/\beval\b[^\n]*\$(REQ|line|value)/);
		// no command is built from the request: only the fixed lists of words are used
		expect(script).not.toMatch(/\bbash -c\b|\bsh -c\b/);
	});
});
