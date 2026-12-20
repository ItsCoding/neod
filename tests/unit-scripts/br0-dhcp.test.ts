import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// install/net/br0-dhcp.sh: the checks verify.sh runs on a DHCP-addressed br0. The proc tree is fake; `ip` and
// `journalctl` are fakes on PATH.

const root = fileURLToPath(new URL("../..", import.meta.url));
const helper = join(root, "install/net/br0-dhcp.sh");

let work: string;
let proc: string;
let bin: string;

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "neo-br0-dhcp-"));
	proc = join(work, "proc");
	bin = join(work, "bin");
	mkdirSync(proc);
	mkdirSync(bin);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function fake(name: string, body: string): void {
	writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

/** A process in the fake proc tree. The command line is NUL-separated, as the kernel gives it. */
function addProcess(
	pid: number,
	comm: string,
	args: string,
	cgroup: string,
): void {
	const dir = join(proc, String(pid));
	mkdirSync(dir);
	writeFileSync(join(dir, "comm"), `${comm}\n`);
	writeFileSync(join(dir, "cmdline"), `${args.split(" ").join("\0")}\0`);
	writeFileSync(join(dir, "cgroup"), `0::${cgroup}\n`);
}

const NETWORKING = "/system.slice/networking.service";
const IFUP = "/system.slice/neo-net-ifup.service";
const APPLY = "/system.slice/neo-net-apply.service";
const ROLLBACK = "/system.slice/neo-net-rollback.service";

function helperRun(command: string) {
	const r = spawnSync("bash", [helper, command, proc], {
		encoding: "utf8",
		timeout: 20_000,
		env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

const DHCPCD_BR0 = "dhcpcd: [privileged proxy] br0 [ip4] [ip6]";
const DHCLIENT_BR0 =
	"dhclient -1 -v -pf /run/dhclient.br0.pid -lf /var/lib/dhcp/dhclient.br0.leases -I br0";
const UDHCPC_BR0 = "udhcpc -R -n -p /run/udhcpc.br0.pid -i br0";

describe("br0-dhcp.sh client-running", () => {
	it("a dhcpcd serving br0 counts, including its privileged proxy", () => {
		addProcess(900, "dhcpcd", DHCPCD_BR0, NETWORKING);
		expect(helperRun("client-running").status).toBe(0);
	});

	it("a dhclient serving br0 counts (ifupdown prefers it when it is installed)", () => {
		addProcess(901, "dhclient", DHCLIENT_BR0, NETWORKING);
		expect(helperRun("client-running").status).toBe(0);
	});

	it("a udhcpc serving br0 counts", () => {
		addProcess(902, "udhcpc", UDHCPC_BR0, NETWORKING);
		expect(helperRun("client-running").status).toBe(0);
	});

	it("clients of other interfaces do not count", () => {
		addProcess(
			903,
			"dhcpcd",
			"dhcpcd: [privileged proxy] vA [ip4] [ip6]",
			NETWORKING,
		);
		addProcess(
			904,
			"dhclient",
			"dhclient -pf /run/dhclient.br0.pid vA",
			NETWORKING,
		);
		expect(helperRun("client-running").status).not.toBe(0);
	});

	it("a process that only mentions br0 is not a client", () => {
		addProcess(905, "sleep", "sleep 900 br0", NETWORKING);
		addProcess(906, "dhcpcd-run-hooks", "dhcpcd-run-hooks br0", NETWORKING);
		addProcess(907, "dhcpcd", "dhcpcd: br0.10 [ip4]", NETWORKING);
		expect(helperRun("client-running").status).not.toBe(0);
	});
});

describe("br0-dhcp.sh client-persistent", () => {
	it("a client in networking.service is persistent", () => {
		addProcess(910, "dhcpcd", DHCPCD_BR0, NETWORKING);
		expect(helperRun("client-persistent").status).toBe(0);
	});

	it("a client in neo-net-ifup.service is persistent", () => {
		addProcess(911, "dhcpcd", DHCPCD_BR0, IFUP);
		expect(helperRun("client-persistent").status).toBe(0);
	});

	it("a dhclient in networking.service is persistent too", () => {
		addProcess(912, "dhclient", DHCLIENT_BR0, NETWORKING);
		expect(helperRun("client-persistent").status).toBe(0);
	});

	it("a client in the neo-net-apply unit is not persistent: it dies with the change", () => {
		addProcess(913, "dhcpcd", DHCPCD_BR0, APPLY);
		expect(helperRun("client-running").status).toBe(0);
		expect(helperRun("client-persistent").status).not.toBe(0);
	});

	it("a client in the neo-net-rollback unit is not persistent either", () => {
		addProcess(914, "dhcpcd", DHCPCD_BR0, ROLLBACK);
		expect(helperRun("client-persistent").status).not.toBe(0);
	});

	it("a unit whose name only ends the same way does not count", () => {
		addProcess(
			915,
			"dhcpcd",
			DHCPCD_BR0,
			"/system.slice/my-networking.service",
		);
		expect(helperRun("client-persistent").status).not.toBe(0);
	});

	it("one client that is not persistent fails the check even beside a persistent one", () => {
		addProcess(916, "dhcpcd", DHCPCD_BR0, NETWORKING);
		addProcess(917, "dhcpcd", DHCPCD_BR0, APPLY);
		expect(helperRun("client-persistent").status).not.toBe(0);
	});

	it("no client at all fails", () => {
		expect(helperRun("client-persistent").status).not.toBe(0);
	});
});

describe("br0-dhcp.sh usage", () => {
	it("an unknown command is a usage error", () => {
		expect(helperRun("nonsense").status).toBe(2);
	});
});

describe("br0-dhcp.sh lease-half-left", () => {
	/** A fake `ip` that prints br0's address lines, and a fake journal with the given lines. */
	function world(addrLines: string[], journal: string[]): void {
		fake("ip", `printf '%s\\n' '${addrLines.join("\n")}'`);
		const log = join(work, "journal.txt");
		writeFileSync(log, journal.map((l) => `${l}\n`).join(""));
		fake("journalctl", `cat '${log}'`);
	}
	const dynamic = (validLft: string) =>
		`14: br0    inet 192.168.1.10/24 brd 192.168.1.255 scope global dynamic noprefixroute br0\\       valid_lft ${validLft} preferred_lft 1sec`;
	const leased = (seconds: number) =>
		`Nov 07 10:33:55 neo-host dhcpcd[6374]: br0: leased 192.168.1.10 for ${seconds} seconds`;

	it("most of the lease left is fine", () => {
		world([dynamic("80000sec")], [leased(86400)]);
		expect(helperRun("lease-half-left").status).toBe(0);
	});

	it("exactly half left is still fine", () => {
		world([dynamic("43200sec")], [leased(86400)]);
		expect(helperRun("lease-half-left").status).toBe(0);
	});

	it("less than half left with the address unchanged means no renewal: fails", () => {
		world([dynamic("40000sec")], [leased(86400)]);
		expect(helperRun("lease-half-left").status).not.toBe(0);
	});

	it("the lease length is the last one logged", () => {
		// 40000 s left: fine against the old 3600 s lease, less than half of the last one (86400 s).
		world([dynamic("40000sec")], [leased(3600), leased(86400)]);
		expect(helperRun("lease-half-left").status).not.toBe(0);
	});

	it("two DHCP addresses on br0: the shorter lifetime is judged, with no shell error", () => {
		world(
			[
				dynamic("80000sec"),
				dynamic("40000sec").replace("192.168.1.10/24", "192.168.1.11/24"),
			],
			[leased(86400)],
		);
		const r = helperRun("lease-half-left");
		expect(r.status).not.toBe(0);
		expect(r.err).toBe("");
	});

	it("two DHCP addresses, both with more than half left, pass without a shell error", () => {
		world(
			[
				dynamic("80000sec"),
				dynamic("70000sec").replace("192.168.1.10/24", "192.168.1.11/24"),
			],
			[leased(86400)],
		);
		const r = helperRun("lease-half-left");
		expect(r.status).toBe(0);
		expect(r.err).toBe("");
	});

	it("a static address beside none dynamic is not judged", () => {
		world(
			[
				"14: br0    inet 192.168.1.10/24 brd 192.168.1.255 scope global br0\\       valid_lft forever preferred_lft forever",
			],
			[],
		);
		expect(helperRun("lease-half-left").status).toBe(0);
	});

	it("no address on br0 is not judged here (another check reports it)", () => {
		world([""], [leased(86400)]);
		expect(helperRun("lease-half-left").status).toBe(0);
	});

	it("no logged lease length means nothing to judge", () => {
		world([dynamic("1000sec")], []);
		expect(helperRun("lease-half-left").status).toBe(0);
	});
});
