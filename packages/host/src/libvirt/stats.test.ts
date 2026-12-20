import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { createDomains } from "./domains.js";
import {
	createStats,
	DOMSTATS_ARGS,
	parseDomifaddr,
	parseDomstats,
	pickAddress,
} from "./stats.js";
import { createVirsh } from "./virsh.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
		"utf8",
	);

const MAC = "52:54:00:aa:bb:01";

describe("parseDomstats", () => {
	const stats = parseDomstats(fixture("domstats-all.txt"), 1234);

	test("one entry per domain, with names that contain spaces", () => {
		expect(stats.map((s) => s.name)).toEqual([
			"fx-linux",
			"fx-win11",
			"Foreign VM_1",
		]);
		expect(stats.every((s) => s.at === 1234)).toBe(true);
	});

	test("a running domain: state, cpu time, balloon, disk and network sums", () => {
		const running = stats[0];
		expect(running).toMatchObject({
			state: 1,
			cpuTimeNs: 6697674000,
			balloonCurrentKiB: 1048576,
			// the guest has not reported these yet
			balloonAvailableKiB: null,
			balloonUnusedKiB: null,
			blockRdBytes: 9728,
			blockWrBytes: 0,
			netRxBytes: 90,
			netTxBytes: 0,
			uuid: "",
			vcpus: 0,
		});
	});

	test("a shut-off domain has state 5 and no traffic", () => {
		expect(stats[1]).toMatchObject({
			state: 5,
			blockRdBytes: 0,
			netRxBytes: 0,
		});
	});

	test("balloon.available and balloon.unused are read when the guest reports them", () => {
		const [s] = parseDomstats(
			"Domain: 'a'\n  state.state=1\n  balloon.current=2097152\n  balloon.available=2000000\n  balloon.unused=500000\n  block.count=2\n  block.0.rd.bytes=10\n  block.0.wr.bytes=20\n  block.1.rd.bytes=1\n  block.1.wr.bytes=2\n  net.count=2\n  net.0.rx.bytes=5\n  net.1.rx.bytes=6\n  net.0.tx.bytes=7\n  net.1.tx.bytes=8\n",
			0,
		);
		expect(s).toMatchObject({
			balloonAvailableKiB: 2000000,
			balloonUnusedKiB: 500000,
			blockRdBytes: 11,
			blockWrBytes: 22,
			netRxBytes: 11,
			netTxBytes: 15,
		});
	});

	test("empty output and lines of no interest give nothing", () => {
		expect(parseDomstats("", 0)).toEqual([]);
		expect(parseDomstats("\nwhatever\n", 0)).toEqual([]);
	});

	test("a domain name with a quote survives", () => {
		expect(parseDomstats("Domain: 'it's'\n  state.state=1\n", 0)[0]?.name).toBe(
			"it's",
		);
	});
});

describe("parseDomifaddr and pickAddress", () => {
	test("the agent table: extra addresses of an interface belong to the interface above", () => {
		const rows = parseDomifaddr(fixture("domifaddr-agent.txt"), "agent");
		expect(rows.map((r) => [r.iface, r.mac, r.address])).toEqual([
			["lo", "00:00:00:00:00:00", "127.0.0.1"],
			["lo", "00:00:00:00:00:00", "::1"],
			["enp1s0", MAC, "fe80::5054:ff:feaa:bb01"],
			["enp1s0", MAC, "192.168.1.44"],
			["enp1s0", MAC, "2001:db8::44"],
			["docker0", "02:42:ac:11:00:01", "172.17.0.1"],
		]);
	});

	test("agent rows of the domain's adapter: IPv4 first, loopback and link-local skipped", () => {
		const rows = parseDomifaddr(fixture("domifaddr-agent.txt"), "agent");
		expect(pickAddress(rows, MAC)).toEqual({
			ip: "192.168.1.44",
			source: "agent",
		});
	});

	test("rows of other adapters (docker0, lo) are never taken", () => {
		const rows = parseDomifaddr(fixture("domifaddr-agent.txt"), "agent");
		expect(pickAddress(rows, "02:42:ac:11:00:02")).toBeNull();
		expect(pickAddress(rows, [])).toBeNull();
	});

	test("the agent beats the lease beats arp", () => {
		const rows = [
			...parseDomifaddr(fixture("domifaddr-arp.txt"), "arp"),
			...parseDomifaddr(fixture("domifaddr-lease.txt"), "lease"),
			...parseDomifaddr(fixture("domifaddr-agent.txt"), "agent"),
		];
		expect(pickAddress(rows, MAC)?.source).toBe("agent");
		expect(
			pickAddress(
				rows.filter((r) => r.source !== "agent"),
				MAC,
			),
		).toEqual({
			ip: "192.168.122.45",
			source: "lease",
		});
	});

	test("an arp row has the prefix /0 and is accepted", () => {
		const rows = parseDomifaddr(fixture("domifaddr-arp.txt"), "arp");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ address: "192.168.122.77", prefix: 0 });
		expect(pickAddress(rows, MAC)).toEqual({
			ip: "192.168.122.77",
			source: "arp",
		});
	});

	test("only IPv6 is better than nothing; link-local alone is nothing", () => {
		const v6 = parseDomifaddr(
			" Name MAC address Protocol Address\n-----\n eth0 52:54:00:aa:bb:01 ipv6 2001:db8::5/64\n",
			"agent",
		);
		expect(pickAddress(v6, MAC)?.ip).toBe("2001:db8::5");
		const local = parseDomifaddr(
			" eth0 52:54:00:aa:bb:01 ipv6 fe80::1/64\n eth0 52:54:00:aa:bb:01 ipv4 169.254.3.4/16\n",
			"lease",
		);
		expect(pickAddress(local, MAC)).toBeNull();
	});

	test("an empty table has no rows", () => {
		expect(
			parseDomifaddr(
				" Name  MAC address  Protocol  Address\n-----\n\n",
				"lease",
			),
		).toEqual([]);
	});

	test("MACs are compared without regard to case", () => {
		const rows = parseDomifaddr(
			" eth0 52:54:00:AA:BB:01 ipv4 10.0.0.2/24\n",
			"agent",
		);
		expect(pickAddress(rows, MAC)?.ip).toBe("10.0.0.2");
	});
});

type Reply = { code?: number; stdout?: string; stderr?: string };

function rig(table: Record<string, Reply>) {
	const calls: string[][] = [];
	const exec: HostExec = async (_file, args) => {
		const argv = args.slice(2);
		calls.push(argv);
		const hit = table[argv.join(" ")];
		if (!hit)
			return {
				code: 1,
				stdout: "",
				stderr: `error: unscripted: ${argv.join(" ")}`,
			};
		return {
			code: hit.code ?? 0,
			stdout: hit.stdout ?? "",
			stderr: hit.stderr ?? "",
		};
	};
	const virsh = createVirsh(exec);
	return { calls, stats: createStats(virsh, createDomains(virsh)) };
}

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const LINUX = fixture("dumpxml-linux-uefi.xml");

describe("createStats", () => {
	test("stats: one domstats call (L12), uuid from the list, vcpus of active domains from the definition", async () => {
		const r = rig({
			[DOMSTATS_ARGS.join(" ")]: { stdout: fixture("domstats-all.txt") },
			"list --all --uuid --name": {
				stdout: `${UUID} fx-linux\n6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a62 fx-win11\n6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a63 Foreign VM_1\n`,
			},
			"dumpxml --domain fx-linux": { stdout: LINUX },
		});
		const stats = await r.stats.stats();
		expect(DOMSTATS_ARGS.join(" ")).toBe(
			"domstats --state --cpu-total --balloon --interface --block --nowait",
		);
		expect(r.calls.filter((c) => c[0] === "domstats")).toHaveLength(1);
		expect(stats.map((s) => [s.name, s.uuid, s.vcpus])).toEqual([
			["fx-linux", UUID, 2],
			["fx-win11", "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a62", 1],
			["Foreign VM_1", "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a63", 1],
		]);
	});

	function addressRig(
		sources: Partial<Record<"agent" | "lease" | "arp", Reply>>,
		domstate = "running (booted)",
	) {
		const table: Record<string, Reply> = {
			"domstate --domain fx-linux --reason": { stdout: `${domstate}\n` },
			"dumpxml --domain fx-linux": { stdout: LINUX },
		};
		for (const source of ["agent", "lease", "arp"] as const)
			table[`domifaddr --domain fx-linux --source ${source}`] = sources[
				source
			] ?? {
				code: 1,
				stderr: "error: Failed to query for interfaces addresses\n",
			};
		return rig(table);
	}

	test("addresses: the agent answers first and the others are not asked", async () => {
		const r = addressRig({ agent: { stdout: fixture("domifaddr-agent.txt") } });
		expect(await r.stats.addresses("fx-linux")).toEqual({
			ip: "192.168.1.44",
			source: "agent",
		});
		expect(r.calls.filter((c) => c[0] === "domifaddr")).toHaveLength(1);
	});

	test("addresses: no agent falls back to the lease, then to arp", async () => {
		const lease = addressRig({
			lease: { stdout: fixture("domifaddr-lease.txt") },
		});
		expect(await lease.stats.addresses("fx-linux")).toEqual({
			ip: "192.168.122.45",
			source: "lease",
		});
		const arp = addressRig({ arp: { stdout: fixture("domifaddr-arp.txt") } });
		expect(await arp.stats.addresses("fx-linux")).toEqual({
			ip: "192.168.122.77",
			source: "arp",
		});
	});

	test("addresses: an empty arp table is null, not an error", async () => {
		const r = addressRig({
			arp: { stdout: " Name MAC address Protocol Address\n----\n\n" },
		});
		expect(await r.stats.addresses("fx-linux")).toBeNull();
	});

	test("addresses: a stopped domain has none and nothing is asked", async () => {
		const r = addressRig({}, "shut off (unknown)");
		expect(await r.stats.addresses("fx-linux")).toBeNull();
		expect(r.calls.some((c) => c[0] === "domifaddr")).toBe(false);
	});

	test("agentInfo: guestinfo lines plus the agent version; null when the agent is not connected", async () => {
		const base = {
			"guestinfo --domain fx-linux --os --hostname --timezone": {
				stdout: fixture("guestinfo.txt"),
			},
			'qemu-agent-command --domain fx-linux {"execute":"guest-info"}': {
				stdout: '{"return":{"version":"9.2.0","supported_commands":[]}}\n',
			},
		};
		const lines = await rig(base).stats.agentInfo("fx-linux");
		expect(lines).toContain(
			"os.pretty-name        : Debian GNU/Linux 13 (trixie)",
		);
		expect(lines?.at(-1)).toBe("agent.version : 9.2.0");
		expect(lines?.some((l) => l === "")).toBe(false);

		const off = rig({
			"guestinfo --domain fx-linux --os --hostname --timezone": {
				code: 1,
				stderr:
					"error: Guest agent is not responding: QEMU guest agent is not connected\n",
			},
		});
		expect(await off.stats.agentInfo("fx-linux")).toBeNull();
	});

	test("agentInfo: a version that is not plain text is left out", async () => {
		const r = rig({
			"guestinfo --domain fx-linux --os --hostname --timezone": {
				stdout: "hostname : a\n",
			},
			'qemu-agent-command --domain fx-linux {"execute":"guest-info"}': {
				stdout: '{"return":{"version":"$(touch x)"}}',
			},
		});
		expect(await r.stats.agentInfo("fx-linux")).toEqual(["hostname : a"]);
	});

	test.each(["-x", "../x", "a\nb"])(
		"hostile name %j is INVALID before any command",
		async (name) => {
			const r = rig({});
			await expect(r.stats.addresses(name)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(r.stats.agentInfo(name)).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(r.calls).toEqual([]);
		},
	);
});
