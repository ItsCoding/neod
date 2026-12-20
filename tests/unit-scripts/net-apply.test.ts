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

// install/net/apply.sh (ifupdown) with fake system commands. The bridge comes up as its own unit (ifup-unit.sh, the
// neo-net-ifup unit, which lasts), so the DHCP client it starts is not left in the transient neo-net-apply unit that
// systemd stops when apply.sh ends. apply.sh runs from a temp directory with fake rollback.sh and br0-dhcp.sh beside it.

const root = fileURLToPath(new URL("../..", import.meta.url));
const netDir = join(root, "install/net");

let work: string;
let net: string;
let bin: string;
let backup: string;
let log: string;

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "neo-net-apply-"));
	net = join(work, "net");
	bin = join(work, "bin");
	backup = join(work, "backup");
	log = join(work, "log.txt");
	mkdirSync(net);
	mkdirSync(bin);
	mkdirSync(backup);
	copyFileSync(join(netDir, "apply.sh"), join(net, "apply.sh"));
	copyFileSync(join(netDir, "ifup-unit.sh"), join(net, "ifup-unit.sh"));
	writeFileSync(
		join(net, "rollback.sh"),
		`#!/bin/bash\necho "rollback $*" >>"${log}"\n`,
	);
	writeFileSync(
		join(net, "br0-dhcp.sh"),
		`#!/bin/bash\necho "br0-dhcp.sh $*" >>"${log}"\nexit "\${FAKE_CLIENT_EXIT:-0}"\n`,
	);
	chmodSync(join(net, "rollback.sh"), 0o755);
	chmodSync(join(net, "br0-dhcp.sh"), 0o755);
	writeFileSync(
		join(backup, "meta"),
		"STACK=ifupdown\nNIC=eth0\nPROFILE=\nPROFILE_UUID=\nPROFILE_AUTOCONNECT=yes\n",
	);
	writeFileSync(
		join(work, "new-dhcp"),
		"auto lo\niface lo inet loopback\n\nauto br0\niface br0 inet dhcp\n\tbridge_ports eth0\n",
	);
	writeFileSync(
		join(work, "new-static"),
		"auto lo\niface lo inet loopback\n\nauto br0\niface br0 inet static\n\taddress 192.168.1.10/24\n",
	);
	fake("ifdown", `echo "ifdown $*" >>"${log}"`);
	fake("ifup", `echo "ifup $*" >>"${log}"`);
	fake("install", `echo "install $*" >>"${log}"`);
	fake("sleep", `echo "sleep $*" >>"${log}"`);
	fake(
		"systemctl",
		`echo "systemctl $*" >>"${log}"\n` +
			`case "$1" in is-active) exit "\${FAKE_UNIT_INACTIVE:-0}" ;; *) exit 0 ;; esac`,
	);
	fake(
		"systemd-run",
		`echo "systemd-run $*" >>"${log}"\nexit "\${FAKE_SDRUN_EXIT:-0}"`,
	);
	fake("ip", `echo "ip $*" >>"${log}"\nprintf '%s' "\${FAKE_BR0_ADDR:-}"`);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function fake(name: string, body: string): void {
	writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

function applyRun(newFile: string, env: Record<string, string> = {}) {
	const r = spawnSync(
		"bash",
		[join(net, "apply.sh"), "ifupdown", backup, join(work, newFile)],
		{
			encoding: "utf8",
			timeout: 20_000,
			env: { PATH: `${bin}:${process.env.PATH ?? ""}`, ...env },
		},
	);
	return { status: r.status, out: r.stdout, err: r.stderr };
}

const calls = (): string[] =>
	existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
// The unit's properties are pinned: dropping RemainAfterExit would let systemd kill the client when ifup exits.
const unitCall =
	/^systemd-run --quiet --unit=neo-net-ifup --property=Type=oneshot --property=RemainAfterExit=yes --property=TimeoutStartSec=60 \/usr\/sbin\/ifup br0$/;
const isRollback = (c: string) => c.startsWith("rollback ");

describe("apply.sh ifupdown with a DHCP stanza", () => {
	it("brings br0 up in the neo-net-ifup unit, checks its address and client, and never runs ifup or networking.service itself", () => {
		const r = applyRun("new-dhcp", {
			FAKE_BR0_ADDR: "14: br0 inet 192.168.1.10/24 scope global dynamic",
		});
		expect(r.status, r.err).toBe(0);
		expect(r.out).toContain("bridge br0 is up");
		expect(calls()).toEqual([
			"ifdown eth0",
			expect.stringMatching(/^install /),
			"systemctl stop neo-net-ifup.service",
			"systemctl reset-failed neo-net-ifup.service",
			expect.stringMatching(unitCall),
			"ip -4 -o addr show dev br0",
			"br0-dhcp.sh client-running",
		]);
		expect(calls().some((c) => c.startsWith("ifup "))).toBe(false);
		expect(calls().some((c) => c.includes("networking"))).toBe(false);
	});

	it("a failing ifup br0 unit rolls back, even when br0 already shows an address", () => {
		// The unit owns the client: when its ifup failed, an address is no sign of a working client.
		const r = applyRun("new-dhcp", {
			FAKE_SDRUN_EXIT: "1",
			FAKE_BR0_ADDR: "14: br0 inet 192.168.1.10/24 scope global dynamic",
		});
		expect(r.status).not.toBe(0);
		expect(r.err).toContain("applying the bridge failed");
		expect(calls().some(isRollback)).toBe(true);
		expect(calls().some((c) => c.startsWith("sleep "))).toBe(false);
	});

	it("no address on br0 after the bounded wait rolls back, having waited 30 seconds", () => {
		const r = applyRun("new-dhcp", { FAKE_BR0_ADDR: "" });
		expect(r.status).not.toBe(0);
		expect(r.err).toContain("br0 has no IPv4 address");
		expect(calls().filter((c) => c === "sleep 1")).toHaveLength(30);
		expect(calls().some(isRollback)).toBe(true);
		expect(readFileSync(join(backup, "apply-failed"), "utf8")).toBe("");
	});

	it("an address without a running DHCP client is not success: rolls back", () => {
		const r = applyRun("new-dhcp", {
			FAKE_CLIENT_EXIT: "1",
			FAKE_BR0_ADDR: "14: br0 inet 192.168.1.10/24 scope global dynamic",
		});
		expect(r.status).not.toBe(0);
		expect(calls().some(isRollback)).toBe(true);
	});

	it("a unit that is no longer active while waiting (a concurrent rollback stopped it) ends the wait at once", () => {
		const r = applyRun("new-dhcp", {
			FAKE_BR0_ADDR: "",
			FAKE_UNIT_INACTIVE: "1",
		});
		expect(r.status).not.toBe(0);
		expect(calls().some((c) => c.startsWith("sleep "))).toBe(false);
		expect(calls().some(isRollback)).toBe(true);
	});
});

describe("apply.sh ifupdown with a static stanza", () => {
	it("brings br0 up in the same unit, and checks no DHCP client", () => {
		const r = applyRun("new-static", {
			FAKE_BR0_ADDR: "14: br0 inet 192.168.1.10/24 scope global br0",
		});
		expect(r.status, r.err).toBe(0);
		expect(calls().some((c) => unitCall.test(c))).toBe(true);
		expect(calls().some((c) => c.startsWith("br0-dhcp.sh"))).toBe(false);
	});
});
