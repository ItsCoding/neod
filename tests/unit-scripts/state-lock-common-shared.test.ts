import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { recoveryPassphrase } from "../../apps/server/src/statelock/recovery.js";
import { Harness } from "./conversion-fixture.js";
import { TEST_BASH } from "./test-bash.js";

// The pieces that convert.sh and copy.sh share with the system move (install/tools/state-lock/common.sh): the recovery key, keyslot 1, the
// service stops and the hold-back drop-ins with their own marker. The conversion's own suites (state-lock-convert, -prepare, -window, -rollback)
// prove that the moved code behaves as it did.

let h: Harness;
afterEach(() => h?.cleanup());

/** Sources common.sh and runs `body` (a bash snippet) against the stand-ins. */
function sh(body: string, env: Record<string, string> = {}) {
	const script = `set -euo pipefail\n. "${join(h.tools, "common.sh")}"\n${body}\n`;
	const r = spawnSync(TEST_BASH, ["-c", script], {
		encoding: "utf8",
		env: {
			PATH: `${h.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
			HOME: h.base,
			NEO_CONV_TESTING: "1",
			NEO_CONV_ROOT: h.root,
			NEO_CONV_POLL_SECONDS: "1",
			NEO_CONV_VM_WAIT_SECONDS: "1",
			STUB_STATE: h.state,
			...env,
		},
	});
	return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const HEX = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

describe("the recovery key", () => {
	test("the bash passphrase is the one recovery.ts makes, and the dashed form is 8 groups of 7", () => {
		h = new Harness();
		const r = sh(
			`conv_recovery_passphrase ${HEX}; echo; conv_recovery_dashed "$(conv_recovery_passphrase ${HEX})"`,
		);
		expect(r.status, r.stderr).toBe(0);
		const [pass, dashed] = r.stdout.trim().split("\n");
		expect(pass).toBe(recoveryPassphrase(Buffer.from(HEX, "hex")));
		expect(pass).toHaveLength(56);
		expect(dashed.split("-")).toHaveLength(8);
		expect(dashed.split("-").every((g) => g.length === 7)).toBe(true);
	});

	test("conv_recovery_key_hex makes 64 hex characters, and a different key each time", () => {
		h = new Harness();
		const r = sh("conv_recovery_key_hex; echo; conv_recovery_key_hex");
		const [a, b] = r.stdout.trim().split("\n");
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(a).not.toBe(b);
	});

	test("conv_add_recovery_key adds keyslot 1 with the password on stdin and never has a secret in argv", () => {
		h = new Harness();
		const pass = recoveryPassphrase(Buffer.from(HEX, "hex"));
		const r = sh(
			`CONV_PASSWORD='correct horse battery staple'; conv_add_recovery_key /dev/sdb3 ${pass}`,
		);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.callsOf("cryptsetup");
		const add = calls.find((c) => c.startsWith("cryptsetup luksAddKey"));
		expect(add).toContain("--key-slot 1");
		expect(add).toContain("--key-file=-");
		expect(add).toContain(
			"--pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000",
		);
		expect(calls.some((c) => c.includes("--test-passphrase"))).toBe(true);
		for (const c of h.calls()) {
			expect(c).not.toContain("correct horse");
			expect(c).not.toContain(pass);
		}
		const stdin = h.stdinCalls();
		expect(stdin).toContain("addkey-stdin correct horse battery staple");
		expect(stdin).toContain(`addkey-new ${pass}`);
	});

	test("a failed test-passphrase makes conv_add_recovery_key return 1 and name the step", () => {
		h = new Harness();
		h.set("recovery-passphrase", "something else");
		const r = sh(
			`CONV_PASSWORD=pw; conv_add_recovery_key /dev/sdb3 ${recoveryPassphrase(Buffer.from(HEX, "hex"))} || echo "rc=$? step=$CONV_RECOVERY_ERROR"`,
		);
		expect(r.stdout).toContain("rc=1 step=test");
	});
});

describe("stopping and starting the services", () => {
	test("conv_units_to_stop lists the active units of the list, last first", () => {
		h = new Harness();
		h.set("active", "docker.service\nneo.service\n");
		const r = sh(
			`conv_units_to_stop "${join(h.install, "state-lock/units.list")}"`,
		);
		expect(r.stdout).toBe("neo.service docker.service ");
	});

	test("conv_running_vms and conv_running_jobs read virsh and systemctl", () => {
		h = new Harness();
		h.set("vms", "vm-one\nvm-two\n");
		h.set("jobs", "neo-job-1.service loaded active running x\n");
		const r = sh("conv_running_vms; echo --; conv_running_jobs");
		expect(r.stdout).toBe("vm-one\nvm-two\n--\nneo-job-1.service\n");
	});

	test("conv_shut_down_vms shuts every VM down and conv_restart_services starts units and VMs again", () => {
		h = new Harness();
		h.set("vms", "vm-one\n");
		h.set("active", "docker.service\nneo.service\n");
		const r = sh(
			`conv_shut_down_vms; conv_stop_units neo.service docker.service; echo "stopped=$CONV_SERVICES_STOPPED"; conv_restart_services; echo "after=$CONV_SERVICES_STOPPED"`,
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("stopped=1");
		expect(r.stdout).toContain("after=0");
		const calls = h.calls();
		const stopNeo = calls.indexOf("systemctl stop -- neo.service");
		const stopDocker = calls.indexOf("systemctl stop -- docker.service");
		expect(stopNeo).toBeGreaterThan(-1);
		expect(stopDocker).toBeGreaterThan(stopNeo);
		// started in the opposite order, and the VM last
		expect(calls.indexOf("systemctl start -- docker.service")).toBeLessThan(
			calls.indexOf("systemctl start -- neo.service"),
		);
		expect(calls).toContain("virsh start vm-one");
	});

	test("a unit that is still active after the stop stops the run", () => {
		h = new Harness();
		h.set("active", "neo.service\n");
		const r = sh(
			"systemctl() { :; }; export -f systemctl; conv_stop_units neo.service",
		);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("neo.service is still running");
	});

	test("a VM that does not shut down in time stops the run before any unit is stopped", () => {
		h = new Harness();
		h.set("vms", "vm-one\n");
		h.set("vm-stubborn", "");
		const r = sh("conv_shut_down_vms");
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("did not shut down in time");
		expect(h.calls().some((c) => c.startsWith("systemctl stop"))).toBe(false);
	});
});

describe("a VM shutdown that times out", () => {
	test("the VMs that did stop are started again (and the stubborn one, still running, is left alone)", () => {
		h = new Harness();
		h.set("vms", "vm-one\nvm-two\n");
		h.set("vm-stubborn-names", "vm-two\n");
		// what a script's exit trap does: conv_restart_services runs when the run ended with the services stopped
		const r = sh("trap conv_restart_services EXIT; conv_shut_down_vms");
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("did not shut down in time");
		expect(r.stderr).toContain("started again");
		const calls = h.calls();
		expect(calls).toContain("virsh start vm-one");
		expect(calls).not.toContain("virsh start vm-two");
		// the one that was still shutting down is named, with what to do when it stops later (review minor 4)
		expect(r.stderr).toContain("vm-two was still shutting down");
		expect(r.stderr).toContain("virsh start vm-two");
		expect(r.stderr).toContain("stops later stays off");
		expect(calls.some((c) => c.startsWith("systemctl stop"))).toBe(false);
	});
});

describe("the hold-back drop-ins", () => {
	const setup = () => {
		h = new Harness();
		mkdirSync(join(h.root, "etc/systemd/system"), { recursive: true });
		for (const u of ["docker.service", "neo.service"])
			writeFileSync(join(h.root, "etc/systemd/system", u), "[Unit]\n");
		return {
			list: join(h.install, "state-lock/units.list"),
			rewire: join(h.install, "state-lock/rewire.sh"),
		};
	};
	const dropin = (unit: string, name: string) =>
		join(h.root, "etc/systemd/system", `${unit}.d`, name);

	test("with its own marker and drop-in name it writes ConditionPathExists=!marker for installed units only", () => {
		const { list, rewire } = setup();
		const r = sh(
			`conv_holdback_write "${h.root}" "${list}" "${rewire}" /etc/neo/system-move-superseded 59-neo-system-move.conf; echo "held=$CONV_HELD"`,
		);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("held=2");
		const text = readFileSync(
			dropin("neo.service", "59-neo-system-move.conf"),
			"utf8",
		);
		expect(text).toContain(
			"ConditionPathExists=!/etc/neo/system-move-superseded",
		);
		expect(text).toContain("system move");
		// neo-helper.service is not installed here: no folder, no drop-in
		expect(
			existsSync(join(h.root, "etc/systemd/system/neo-helper.service.d")),
		).toBe(false);
	});

	test("the defaults are the conversion's, byte for byte", () => {
		const { list, rewire } = setup();
		const r = sh(`conv_holdback_write "${h.root}" "${list}" "${rewire}"`);
		expect(r.status, r.stderr).toBe(0);
		expect(
			readFileSync(
				dropin("neo.service", "48-neo-conversion-window.conf"),
				"utf8",
			),
		).toBe(
			"[Unit]\n# Written by the conversion (install/tools/state-lock/convert.sh) with /etc/neo/conversion-window: nothing that uses the state starts while that\n# file is there (a stop inside the conversion). Removed with it.\nConditionPathExists=!/etc/neo/conversion-window\n",
		);
	});

	test("conv_holdback_remove with a name removes only those files and leaves the conversion's drop-in", () => {
		const { list, rewire } = setup();
		const w = sh(
			`conv_holdback_write "${h.root}" "${list}" "${rewire}"; conv_holdback_write "${h.root}" "${list}" "${rewire}" /etc/neo/system-move-superseded 59-neo-system-move.conf; conv_holdback_remove "${h.root}" 59-neo-system-move.conf`,
		);
		expect(w.status, w.stderr).toBe(0);
		expect(existsSync(dropin("neo.service", "59-neo-system-move.conf"))).toBe(
			false,
		);
		expect(
			existsSync(dropin("neo.service", "48-neo-conversion-window.conf")),
		).toBe(true);
	});

	test("a drop-in name or marker that is not a plain one is refused", () => {
		const { list, rewire } = setup();
		const a = sh(
			`conv_holdback_write "${h.root}" "${list}" "${rewire}" /etc/x ../evil.conf`,
		);
		expect(a.status).not.toBe(0);
		const b = sh(
			`conv_holdback_write "${h.root}" "${list}" "${rewire}" relative 59-x.conf`,
		);
		expect(b.status).not.toBe(0);
	});
});

describe("device names", () => {
	const ok = (dev: string, testing: boolean) => {
		const env: Record<string, string> = { PATH: "/usr/bin:/bin" };
		if (testing) env.NEO_CONV_TESTING = "1";
		const script = `set -euo pipefail\n. "${join(h.tools, "common.sh")}"\nconv_device_name_ok ${dev} && echo yes || echo no\n`;
		const r = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8", env });
		return r.stdout.trim();
	};

	test("loop devices are a disk of the tests only: the dev target's loop disks pass under the tests' switch, never on a host", () => {
		h = new Harness();
		expect(ok("/dev/loop3", true)).toBe("yes");
		expect(ok("/dev/loop3p2", true)).toBe("yes");
		expect(ok("/dev/loop3", false)).toBe("no");
		expect(ok("/dev/loop", true)).toBe("no");
		expect(ok("/dev/sda", false)).toBe("yes");
		expect(ok("/dev/nvme0n1p3", false)).toBe("yes");
		expect(ok("/dev/dm-0", true)).toBe("no");
	});
});
