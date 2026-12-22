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
	fake("ifdown", `echo "ifdown $*" >>"${log}"\nexit "\${FAKE_IFDOWN_EXIT:-0}"`);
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
	fake(
		"ip",
		`echo "ip $*" >>"${log}"\n` +
			`case "$*" in *"link show"*) printf '%s' "\${FAKE_LINK:-}" ;; *) printf '%s' "\${FAKE_BR0_ADDR:-}" ;; esac`,
	);
	// flock is a Linux tool (not on a Mac); the lock itself is covered by the real-host cases.
	fake("flock", "exit 0");
	// A change that waits for its confirmation: the marker the rollback and the confirmation work on.
	writeFileSync(join(work, "pending"), `${backup}\n1\n`);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function fake(name: string, body: string): void {
	writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

function applyRun(
	newFile: string,
	env: Record<string, string> = {},
	stack = "ifupdown",
) {
	const r = spawnSync(
		"bash",
		[join(net, "apply.sh"), stack, backup, join(work, newFile)],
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

describe("apply.sh: `applied` and the confirm window", () => {
	const goodAddr = "14: br0 inet 192.168.1.10/24 scope global dynamic";

	it("never writes `applied` once a rollback has finished, and says nothing is up", () => {
		// The timer's rollback finished just before apply.sh looked: the bridge is gone, so it must not be called up.
		writeFileSync(join(backup, "rolled-back"), "");
		const r = applyRun("new-static", { FAKE_BR0_ADDR: goodAddr });
		expect(r.status).toBe(1);
		expect(existsSync(join(backup, "applied"))).toBe(false);
		expect(r.out).not.toContain("bridge br0 is up");
	});

	it("a step that fails because the timer's rollback came first is not reported as a failed apply", () => {
		writeFileSync(join(backup, "rolled-back"), "");
		const r = applyRun("new-static", { FAKE_IFDOWN_EXIT: "1" });
		expect(r.status).toBe(1);
		expect(existsSync(join(backup, "apply-failed"))).toBe(false);
		expect(existsSync(join(backup, "applied"))).toBe(false);
	});

	it("never writes `applied` when the marker is gone (confirmed or rolled back)", () => {
		rmSync(join(work, "pending"));
		const r = applyRun("new-static", { FAKE_BR0_ADDR: goodAddr });
		expect(r.status).toBe(1);
		expect(existsSync(join(backup, "applied"))).toBe(false);
	});

	it("writes `applied` and starts the whole confirm window over, in the marker and in the timer", () => {
		writeFileSync(
			join(backup, "meta"),
			"STACK=ifupdown\nNIC=eth0\nPROFILE=\nPROFILE_UUID=\nPROFILE_AUTOCONNECT=yes\nCONFIRM_SECONDS=45\n",
		);
		const before = Math.floor(Date.now() / 1000);
		const r = applyRun("new-static", { FAKE_BR0_ADDR: goodAddr });
		expect(r.status, r.err).toBe(0);
		expect(existsSync(join(backup, "applied"))).toBe(true);
		const c = calls();
		const stop = c.indexOf("systemctl stop neo-net-rollback.timer");
		const arm = c.findIndex((x) =>
			x.startsWith(
				"systemd-run --quiet --unit=neo-net-rollback --on-active=45s",
			),
		);
		expect(stop).toBeGreaterThan(-1);
		expect(arm).toBeGreaterThan(stop);
		expect(c[arm]).toContain(`${join(net, "rollback.sh")} ${backup}`);
		const [first, end] = readFileSync(join(work, "pending"), "utf8")
			.trim()
			.split("\n");
		expect(first).toBe(backup);
		expect(Number(end)).toBeGreaterThanOrEqual(before + 45);
	});

	it("a timer that cannot be armed again rolls back", () => {
		writeFileSync(
			join(backup, "meta"),
			"STACK=ifupdown\nNIC=eth0\nPROFILE=\nPROFILE_UUID=\nPROFILE_AUTOCONNECT=yes\nCONFIRM_SECONDS=45\n",
		);
		// The unit for br0 is the first systemd-run, the timer the second: only the timer fails.
		fake(
			"systemd-run",
			`echo "systemd-run $*" >>"${log}"\ncase "$*" in *neo-net-rollback*) exit 1 ;; esac`,
		);
		const r = applyRun("new-static", { FAKE_BR0_ADDR: goodAddr });
		expect(r.status).toBe(1);
		expect(calls().some(isRollback)).toBe(true);
	});
});

describe("apply.sh networkmanager: br0 is up only when it really is", () => {
	const uuid = "0a1b2c3d-1111-2222-3333-444455556666";
	const linkInBridge =
		"3: eth0: <BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue master br0 state UP mode DEFAULT";
	const linkAlone =
		"3: eth0: <BROADCAST,MULTICAST,UP> mtu 1500 qdisc fq_codel state UP mode DEFAULT";
	const dhcpAddr =
		"14: br0    inet 192.168.1.50/24 brd 192.168.1.255 scope global dynamic br0";
	const good = { FAKE_LINK: linkInBridge, FAKE_BR0_ADDR: dhcpAddr };

	const meta = (extra = "") =>
		writeFileSync(
			join(backup, "meta"),
			`STACK=networkmanager\nNIC=eth0\nPROFILE=old\nPROFILE_UUID=${uuid}\nPROFILE_AUTOCONNECT=yes\n${extra}`,
		);
	const sleeps = () => calls().filter((c) => c === "sleep 1").length;

	beforeEach(() => {
		meta();
		writeFileSync(
			join(work, "nm-auto"),
			"connection add type bridge ifname br0 con-name br0 bridge.stp no ipv4.method auto\n" +
				"connection add type bridge-slave ifname eth0 master br0 con-name br0-port\n" +
				"connection up br0\nconnection up br0-port\n",
		);
		writeFileSync(
			join(work, "nm-static"),
			"connection add type bridge ifname br0 con-name br0 bridge.stp no ipv4.method manual ipv4.addresses 192.168.1.50/24 ipv4.gateway 192.168.1.1\n" +
				"connection add type bridge-slave ifname eth0 master br0 con-name br0-port\n" +
				"connection up br0\nconnection up br0-port\n",
		);
		fake(
			"nmcli",
			`echo "nmcli $*" >>"${log}"\n` +
				`case "$*" in\n` +
				`"-t -g RUNNING general") if [ "\${FAKE_NM_DOWN:-}" = 1 ]; then exit 8; fi; echo running ;;\n` +
				`"-t -g GENERAL.STATE device show br0") echo "\${FAKE_BR0_STATE:-100 (connected)}" ;;\n` +
				`"-t -g GENERAL.STATE device show eth0") echo "\${FAKE_NIC_STATE:-100 (connected)}" ;;\n` +
				`esac`,
		);
	});

	it("a DHCP bridge with its address, its port in it and both connected is up", () => {
		const r = applyRun("nm-auto", good, "networkmanager");
		expect(r.status, r.err).toBe(0);
		expect(existsSync(join(backup, "applied"))).toBe(true);
		expect(sleeps()).toBe(0);
	});

	it("br0 connected without an IPv4 address is not up: rolls back after 40 s and says why", () => {
		const r = applyRun(
			"nm-auto",
			{ ...good, FAKE_BR0_ADDR: "" },
			"networkmanager",
		);
		expect(r.status).not.toBe(0);
		expect(sleeps()).toBe(40);
		expect(r.err).toContain("br0 has no IPv4 address");
		expect(calls().some(isRollback)).toBe(true);
		expect(existsSync(join(backup, "applied"))).toBe(false);
		expect(readFileSync(join(backup, "apply-failed"), "utf8")).toContain(
			"br0 has no IPv4 address",
		);
	});

	it("an IPv6-only host (the NIC had no IPv4 address before) is not rolled back for the address it never had", () => {
		meta("HAD_IPV4=no\n");
		const r = applyRun(
			"nm-auto",
			{ ...good, FAKE_BR0_ADDR: "" },
			"networkmanager",
		);
		expect(r.status, r.err).toBe(0);
		expect(existsSync(join(backup, "applied"))).toBe(true);
		expect(calls().some(isRollback)).toBe(false);
	});

	it("a static bridge needs that very address, not just any", () => {
		const other = {
			...good,
			FAKE_BR0_ADDR: "14: br0    inet 192.168.1.77/24 scope global br0",
		};
		const wrong = applyRun("nm-static", other, "networkmanager");
		expect(wrong.status).not.toBe(0);
		expect(wrong.err).toContain("does not have its address 192.168.1.50");
		expect(calls().some(isRollback)).toBe(true);
		rmSync(log);
		rmSync(join(backup, "apply-failed"));
		const right = applyRun(
			"nm-static",
			{
				...good,
				FAKE_BR0_ADDR: "14: br0    inet 192.168.1.50/24 scope global br0",
			},
			"networkmanager",
		);
		expect(right.status, right.err).toBe(0);
		expect(existsSync(join(backup, "applied"))).toBe(true);
	});

	it("a NIC that is not a port of br0 is not up, even when both devices say connected", () => {
		const r = applyRun(
			"nm-auto",
			{ ...good, FAKE_LINK: linkAlone },
			"networkmanager",
		);
		expect(r.status).not.toBe(0);
		expect(r.err).toContain("eth0 is not a port of br0");
		expect(calls().some(isRollback)).toBe(true);
		expect(existsSync(join(backup, "applied"))).toBe(false);
	});

	it("a bridge that is still activating is waited for, within 40 s", () => {
		const r = applyRun(
			"nm-auto",
			{ ...good, FAKE_BR0_STATE: "40 (connecting (getting IP configuration))" },
			"networkmanager",
		);
		expect(r.status).not.toBe(0);
		expect(sleeps()).toBe(40);
		expect(r.err).toContain("br0 is not connected in NetworkManager");
	});

	it("NetworkManager that is not reachable is told apart from a bridge that is not connected", () => {
		const down = applyRun(
			"nm-auto",
			{ ...good, FAKE_NM_DOWN: "1" },
			"networkmanager",
		);
		expect(down.status).not.toBe(0);
		expect(down.err).toContain("NetworkManager is not reachable");
		expect(down.err).not.toContain("not connected");
		expect(readFileSync(join(backup, "apply-failed"), "utf8")).toContain(
			"NetworkManager is not reachable",
		);
	});

	it("the timer's rollback finishing during the wait ends it at once, without a second rollback", () => {
		writeFileSync(join(backup, "rolled-back"), "");
		const r = applyRun(
			"nm-auto",
			{ ...good, FAKE_BR0_ADDR: "" },
			"networkmanager",
		);
		expect(r.status).toBe(1);
		expect(sleeps()).toBe(0);
		expect(calls().some(isRollback)).toBe(false);
	});

	it("a backup without a valid profile uuid rolls back instead of ending with no word", () => {
		writeFileSync(
			join(backup, "meta"),
			"STACK=networkmanager\nNIC=eth0\nPROFILE=old\nPROFILE_UUID=nope\nPROFILE_AUTOCONNECT=yes\n",
		);
		const r = applyRun("nm-auto", good, "networkmanager");
		expect(r.status).toBe(1);
		expect(calls().some(isRollback)).toBe(true);
		expect(existsSync(join(backup, "apply-failed"))).toBe(true);
	});
});
