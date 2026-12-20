import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// install/net/rollback.sh, ifupdown branch, with fake system commands. The state directory comes from NEO_NET_STATE and
// flock, sleep and logger are fakes (macOS has no flock; logger must not reach the real syslog). The NIC comes back in the
// neo-net-ifup unit, tried twice; a bare ifup runs only after both tries, and then it is logged as a failure.

const root = fileURLToPath(new URL("../..", import.meta.url));
const netDir = join(root, "install/net");

let work: string;
let net: string;
let bin: string;
let state: string;
let backup: string;
let log: string;

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "neo-net-rollback-"));
	net = join(work, "net");
	bin = join(work, "bin");
	state = join(work, "state");
	backup = join(work, "backup-1700000000");
	log = join(work, "log.txt");
	mkdirSync(net);
	mkdirSync(bin);
	mkdirSync(state);
	mkdirSync(backup);
	copyFileSync(join(netDir, "rollback.sh"), join(net, "rollback.sh"));
	copyFileSync(join(netDir, "ifup-unit.sh"), join(net, "ifup-unit.sh"));
	writeFileSync(
		join(backup, "meta"),
		"STACK=ifupdown\nNIC=eth0\nPROFILE=\nPROFILE_UUID=\nPROFILE_AUTOCONNECT=yes\n",
	);
	writeFileSync(
		join(backup, "interfaces"),
		"auto eth0\niface eth0 inet dhcp\n",
	);
	writeFileSync(join(state, "pending"), `${backup}\n9999999999\n`);
	fake("flock", "exit 0");
	fake("sleep", `echo "sleep $*" >>"${log}"`);
	fake("logger", `echo "logger $*" >>"${log}"`);
	fake("ifdown", `echo "ifdown $*" >>"${log}"`);
	fake("ifup", `echo "ifup $*" >>"${log}"\nexit "\${FAKE_IFUP_EXIT:-0}"`);
	fake("install", `echo "install $*" >>"${log}"`);
	fake("ip", `echo "ip $*" >>"${log}"`);
	fake("systemctl", `echo "systemctl $*" >>"${log}"\nexit 0`);
	// The first FAKE_SDRUN_FAILS calls fail; later ones succeed.
	fake(
		"systemd-run",
		`n="$(cat "${log}" 2>/dev/null | grep -c '^systemd-run')"\n` +
			`echo "systemd-run $*" >>"${log}"\n` +
			`if [ "$n" -lt "\${FAKE_SDRUN_FAILS:-0}" ]; then exit 1; fi\nexit 0`,
	);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function fake(name: string, body: string): void {
	writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

function rollback(args: string[], env: Record<string, string> = {}) {
	const r = spawnSync("bash", [join(net, "rollback.sh"), ...args], {
		encoding: "utf8",
		timeout: 20_000,
		env: {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			NEO_NET_STATE: state,
			...env,
		},
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

const calls = (): string[] =>
	existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
const callsStarting = (name: string) =>
	calls().filter((c) => c.startsWith(name));
// The unit's properties are pinned: dropping RemainAfterExit would let systemd kill the client when ifup exits.
const unitCall =
	/^systemd-run --quiet --unit=neo-net-ifup --property=Type=oneshot --property=RemainAfterExit=yes --property=TimeoutStartSec=60 \/usr\/sbin\/ifup eth0$/;
const installLine = () =>
	`install -m 0644 -o root -g root ${backup}/interfaces /etc/network/interfaces`;

describe("rollback.sh ifupdown, timer mode", () => {
	it("stops the bridge's unit, restores the file, takes br0 down, and brings the NIC up in the neo-net-ifup unit", () => {
		const r = rollback([backup]);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toContain("rolled back");
		expect(calls()).toEqual([
			"systemctl stop neo-net-ifup.service",
			"ifdown br0",
			installLine(),
			"systemctl stop neo-net-ifup.service",
			"systemctl reset-failed neo-net-ifup.service",
			expect.stringMatching(unitCall),
		]);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
		expect(existsSync(join(state, "pending"))).toBe(false);
	});

	it("never runs a bare ifup for the NIC when the unit works", () => {
		rollback([backup]);
		expect(calls().some((c) => c.startsWith("ifup "))).toBe(false);
	});

	it("a unit that fails once is tried again after 5 s, and that is enough: no bare ifup, no loud log", () => {
		const r = rollback([backup], { FAKE_SDRUN_FAILS: "1" });
		expect(r.status, r.err).toBe(0);
		expect(callsStarting("systemd-run")).toHaveLength(2);
		expect(calls()).toContain("sleep 5");
		expect(calls().some((c) => c.startsWith("ifup "))).toBe(false);
		expect(calls().some((c) => c.startsWith("logger "))).toBe(false);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("when both unit tries fail, the bare ifup is the last step, after both, and it is logged loudly", () => {
		const r = rollback([backup], { FAKE_SDRUN_FAILS: "2" });
		expect(r.status, r.err).toBe(0);
		const seq = calls();
		const unitTries = seq.flatMap((c, i) =>
			c.startsWith("systemd-run") ? [i] : [],
		);
		const bare = seq.indexOf("ifup eth0");
		expect(unitTries).toHaveLength(2);
		expect(bare).toBeGreaterThan(unitTries[1] ?? Number.POSITIVE_INFINITY);
		expect(seq.at(-1)).toBe("ifup eth0");
		expect(r.err).toContain("Reboot the host");
		expect(
			seq.some((c) => c.startsWith("logger ") && c.includes("-p daemon.crit")),
		).toBe(true);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("a bare ifup that fails too does not stop the rollback from finishing", () => {
		const r = rollback([backup], {
			FAKE_SDRUN_FAILS: "2",
			FAKE_IFUP_EXIT: "1",
		});
		expect(r.status, r.err).toBe(0);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
		expect(existsSync(join(state, "pending"))).toBe(false);
	});
});

describe("rollback.sh ifupdown, boot mode", () => {
	it("restores the file and brings nothing up: networking.service does that at boot", () => {
		const r = rollback(["--boot"]);
		expect(r.status, r.err).toBe(0);
		expect(calls()).toEqual([installLine()]);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});
});

describe("rollback.sh ifupdown, pending mode and the no-op cases", () => {
	it("--pending takes the backup from the marker, like the timer mode", () => {
		const r = rollback(["--pending"]);
		expect(r.status, r.err).toBe(0);
		expect(calls().some((c) => unitCall.test(c))).toBe(true);
		expect(existsSync(join(backup, "rolled-back"))).toBe(true);
	});

	it("without a pending change it does nothing", () => {
		rmSync(join(state, "pending"));
		const r = rollback([backup]);
		expect(r.status).toBe(0);
		expect(r.out).toContain("no bridge change is pending");
		expect(calls()).toEqual([]);
	});

	it("an already rolled-back backup only clears the marker", () => {
		writeFileSync(join(backup, "rolled-back"), "");
		const r = rollback([backup]);
		expect(r.status).toBe(0);
		expect(calls()).toEqual([]);
		expect(existsSync(join(state, "pending"))).toBe(false);
	});
});
