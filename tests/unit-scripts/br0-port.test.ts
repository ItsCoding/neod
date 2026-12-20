import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The br0 port check of verify.sh (install/net/br0-port.sh) against a fake sysfs tree: a running VM's tap is a port of
// br0 as well, and must not make the check fail.

const root = fileURLToPath(new URL("../..", import.meta.url));
const check = join(root, "install/net/br0-port.sh");

const BR_MAC = "52:54:00:aa:bb:cc";
const NIC_MAC = BR_MAC;

type Device = { name: string; mac: string; virtual?: boolean };

let sys: string;

beforeEach(() => {
	sys = join(mkdtempSync(join(tmpdir(), "neo-br0-")), "sys");
	mkdirSync(join(sys, "class/net"), { recursive: true });
});
afterEach(() => rmSync(dirname(sys), { recursive: true, force: true }));

/** A device's real directory under devices/ and its link from class/net, as the kernel lays them out. */
function addDevice(name: string, mac: string, virtual = false): void {
	const real = virtual
		? join(sys, "devices/virtual/net", name)
		: join(sys, "devices/pci0000:00/net", name);
	mkdirSync(real, { recursive: true });
	writeFileSync(join(real, "address"), `${mac}\n`);
	const rel = virtual
		? `../../devices/virtual/net/${name}`
		: `../../devices/pci0000:00/net/${name}`;
	symlinkSync(rel, join(sys, "class/net", name));
}

/** br0 with the given ports (their names are linked under br0/brif, as the kernel does). */
function addBridge(devices: Device[], ports: string[], brMac = BR_MAC): void {
	for (const d of devices) addDevice(d.name, d.mac, d.virtual);
	addDevice("br0", brMac, true);
	const brif = join(sys, "devices/virtual/net/br0/brif");
	mkdirSync(brif, { recursive: true });
	for (const port of ports)
		symlinkSync(join(sys, "class/net", port), join(brif, port));
}

function run(sysRoot: string = sys) {
	const r = spawnSync("bash", [check, sysRoot], {
		encoding: "utf8",
		timeout: 20_000,
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

describe("br0-port.sh", () => {
	it("a NIC as the only port, with br0's MAC, passes", () => {
		addBridge([{ name: "eth0", mac: NIC_MAC }], ["eth0"]);
		expect(run().status).toBe(0);
	});

	it("a running VM's tap does not count: NIC plus one tap passes", () => {
		addBridge(
			[
				{ name: "eth0", mac: NIC_MAC },
				{ name: "vnet0", mac: "fe:54:00:11:22:33", virtual: true },
			],
			["eth0", "vnet0"],
		);
		expect(run().status).toBe(0);
	});

	it("several taps do not count either", () => {
		addBridge(
			[
				{ name: "eth0", mac: NIC_MAC },
				{ name: "vnet0", mac: "fe:54:00:11:22:33", virtual: true },
				{ name: "vnet1", mac: "fe:54:00:44:55:66", virtual: true },
			],
			["eth0", "vnet0", "vnet1"],
		);
		expect(run().status).toBe(0);
	});

	it("a tap alone is no port of its own: fails", () => {
		addBridge(
			[{ name: "vnet0", mac: "fe:54:00:11:22:33", virtual: true }],
			["vnet0"],
		);
		expect(run().status).not.toBe(0);
	});

	it("no port at all fails", () => {
		addBridge([], []);
		expect(run().status).not.toBe(0);
	});

	it("two NIC ports fail", () => {
		addBridge(
			[
				{ name: "eth0", mac: NIC_MAC },
				{ name: "eth1", mac: "52:54:00:00:00:01" },
			],
			["eth0", "eth1"],
		);
		expect(run().status).not.toBe(0);
	});

	it("a NIC whose MAC is not br0's fails, even with taps running", () => {
		addBridge(
			[
				{ name: "eth0", mac: "52:54:00:99:99:99" },
				{ name: "vnet0", mac: "fe:54:00:11:22:33", virtual: true },
			],
			["eth0", "vnet0"],
		);
		expect(run().status).not.toBe(0);
	});

	it("the dummy stand-in of the test environment passes (virtual, with br0's MAC)", () => {
		addBridge([{ name: "dummy0", mac: NIC_MAC, virtual: true }], ["dummy0"]);
		expect(run().status).toBe(0);
	});

	it("a virtual port with br0's MAC still counts, so a NIC beside it fails", () => {
		addBridge(
			[
				{ name: "dummy0", mac: NIC_MAC, virtual: true },
				{ name: "eth0", mac: "52:54:00:00:00:01" },
			],
			["dummy0", "eth0"],
		);
		expect(run().status).not.toBe(0);
	});

	it("a missing sysfs fails", () => {
		expect(run(join(sys, "absent")).status).not.toBe(0);
	});
});
