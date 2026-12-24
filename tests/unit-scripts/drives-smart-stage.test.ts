import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// The first block of install stage 63 (smartmontools, for the health of the drives), run for real with apt-get and systemctl as
// shell functions and smartctl at a temporary path. The role is what `neo_is_worker` says; the panel's part of the stage is ended
// at its first command.

const INSTALL = join(import.meta.dirname, "..", "..", "install");
const stage = readFileSync(join(INSTALL, "stages", "63-drives.sh"), "utf8");

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

interface Host {
	/** smartctl is there before the run. */
	installed?: boolean;
	/** The unit of smartd was known to systemd before the run. */
	unit?: boolean;
	/** apt-get can fetch the package. */
	fetch?: boolean;
	/** apt-get leaves the unit behind although it failed. */
	half?: boolean;
	disableFails?: boolean;
	worker?: boolean;
}

function run(host: Host) {
	const dir = mkdtempSync(join(tmpdir(), "neo-smart-stage-"));
	dirs.push(dir);
	const smartctl = join(dir, "smartctl");
	const unit = join(dir, "unit");
	const calls = join(dir, "calls");
	writeFileSync(calls, "");
	writeFileSync(unit, host.unit ? "loaded" : "not-found");
	if (host.installed) {
		writeFileSync(smartctl, "");
		chmodSync(smartctl, 0o755);
	}
	const copy = stage.replaceAll("/usr/sbin/smartctl", smartctl);
	expect(copy).toContain(`[ ! -x ${smartctl} ]`);
	writeFileSync(join(dir, "stage.sh"), copy);
	const fetch = host.fetch !== false;
	writeFileSync(
		join(dir, "run.sh"),
		`set -euo pipefail
log() { echo "log: $*"; }
neo_is_worker() { ${host.worker ? "return 0" : "return 1"}; }
apt-get() {
	echo "apt-get $*" >>"${calls}"
	[ "$1" = install ] || return 0
	${fetch ? `printf loaded >"${unit}"; : >"${smartctl}"; chmod 755 "${smartctl}"` : host.half ? `printf loaded >"${unit}"; return 100` : "return 100"}
}
systemctl() {
	if [ "$1" = show ]; then cat "${unit}"; return 0; fi
	echo "systemctl $*" >>"${calls}"
	${host.disableFails ? '[ "$1" != disable ]' : "return 0"}
}
mountpoint() { echo "the panel's part" ; exit 0; }
. "${join(dir, "stage.sh")}"
echo "stage returned"
`,
	);
	const result = spawnSync(TEST_BASH, [join(dir, "run.sh")], {
		encoding: "utf8",
	});
	return {
		status: result.status,
		out: result.stdout,
		calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
	};
}

const install = "apt-get install -y -qq --no-install-recommends smartmontools";
const disable = "systemctl disable --now smartmontools.service";

describe("stage 63: smartmontools", () => {
	test("a missing package is installed, and the daemon it brought is switched off", () => {
		const r = run({});
		expect(r.status).toBe(0);
		expect(r.calls).toEqual(["apt-get update -qq", install, disable]);
	});

	test("a unit that was there before is not touched", () => {
		const r = run({ unit: true });
		expect(r.status).toBe(0);
		expect(r.calls).toEqual(["apt-get update -qq", install]);
	});

	test("a smartmontools that is there is left alone: nothing is fetched or switched off", () => {
		const r = run({ installed: true, unit: true, worker: true });
		expect(r.status).toBe(0);
		expect(r.calls).toEqual([]);
	});

	test("a package that cannot be fetched is logged, and the stage goes on", () => {
		for (const worker of [true, false]) {
			const r = run({ fetch: false, worker });
			expect(r.status).toBe(0);
			expect(r.out).toContain(
				"log: drives: smartmontools could not be installed",
			);
			expect(r.out).toContain(worker ? "stage returned" : "the panel's part");
			expect(r.calls).toEqual(["apt-get update -qq", install]);
		}
	});

	test("a half installed package does not leave its daemon on", () => {
		expect(run({ fetch: false, half: true }).calls).toContain(disable);
	});

	test("a daemon that cannot be switched off does not fail the update", () => {
		const r = run({ disableFails: true, worker: true });
		expect(r.status).toBe(0);
		expect(r.out).toContain("smartd could not be switched off");
		expect(r.out).toContain("stage returned");
	});

	test("a second box gets this block and nothing else of the stage", () => {
		const r = run({ worker: true });
		expect(r.status).toBe(0);
		expect(r.out).toContain("stage returned");
		expect(r.out).not.toContain("the panel's part");
		expect(r.calls).toEqual(["apt-get update -qq", install, disable]);
		expect(run({}).out).toContain("the panel's part");
	});
});

describe("verify.sh", () => {
	const verify = readFileSync(join(INSTALL, "verify.sh"), "utf8");
	const body = /\nsmartctl_verify\(\) \{\n[\s\S]*?\n\}\n/.exec(verify)?.[0];

	test("says whether the tool is there and never fails, for both roles", () => {
		expect(body).toBeDefined();
		for (const [there, word] of [
			[true, "pass"],
			[false, "info"],
		] as const) {
			const r = spawnSync(
				TEST_BASH,
				[
					"-c",
					`set -euo pipefail\npass() { echo "pass $*"; }\ninfo() { echo "info $*"; }\nfail() { echo "fail $*"; exit 1; }\n${body?.replaceAll("/usr/sbin/smartctl", there ? "/bin/sh" : "/nowhere/smartctl")}\nsmartctl_verify`,
				],
				{ encoding: "utf8" },
			);
			expect(r.status).toBe(0);
			expect(r.stdout.startsWith(`${word} `)).toBe(true);
		}
		// once in the worker's list and once in the panel's
		expect(verify.match(/^\t?smartctl_verify$/gm)).toHaveLength(2);
	});
});
