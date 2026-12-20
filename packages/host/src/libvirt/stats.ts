import { NeoError } from "@neo/shared";
import type { DomainStats, VmDriver } from "../ports.js";
import { type Domains, domainRef, listDomainRows } from "./domains.js";
import type { Virsh } from "./virsh.js";

type StatsMethods = Pick<VmDriver, "stats" | "addresses" | "agentInfo">;

/** L12: one call for all domains; `--nowait` so a busy domain does not hold the others up. */
export const DOMSTATS_ARGS = [
	"domstats",
	"--state",
	"--cpu-total",
	"--balloon",
	"--interface",
	"--block",
	"--nowait",
];

/**
 * `virsh domstats` output. A block starts with `Domain: '<name>'`; the values are `key=value` lines. The output has
 * neither the uuid nor the vCPU count (the caller fills `uuid` and `vcpus`: 0 here). A value that is missing is 0, the
 * balloon figures are null when the guest does not report them. The numbers of a shut-off domain are stale.
 */
export function parseDomstats(text: string, at: number): DomainStats[] {
	const out: DomainStats[] = [];
	let current: Map<string, string> | null = null;
	let name = "";
	const flush = () => {
		if (!current) return;
		const num = (key: string): number => {
			const value = Number(current?.get(key));
			return Number.isFinite(value) && value >= 0 ? value : 0;
		};
		const optional = (key: string): number | null => {
			const raw = current?.get(key);
			if (raw === undefined) return null;
			const value = Number(raw);
			return Number.isFinite(value) && value >= 0 ? value : null;
		};
		const sum = (count: string, pattern: (i: number) => string): number => {
			let total = 0;
			for (let i = 0; i < num(count); i++) total += num(pattern(i));
			return total;
		};
		out.push({
			name,
			uuid: "",
			state: num("state.state"),
			at,
			cpuTimeNs: num("cpu.time"),
			vcpus: 0,
			balloonCurrentKiB: optional("balloon.current"),
			balloonAvailableKiB: optional("balloon.available"),
			balloonUnusedKiB: optional("balloon.unused"),
			blockRdBytes: sum("block.count", (i) => `block.${i}.rd.bytes`),
			blockWrBytes: sum("block.count", (i) => `block.${i}.wr.bytes`),
			netRxBytes: sum("net.count", (i) => `net.${i}.rx.bytes`),
			netTxBytes: sum("net.count", (i) => `net.${i}.tx.bytes`),
		});
	};
	for (const raw of text.split("\n")) {
		const line = raw.trimEnd();
		const header = /^Domain: '(.*)'$/.exec(line);
		if (header) {
			flush();
			name = header[1] ?? "";
			current = new Map();
			continue;
		}
		const pair = /^\s+([\w.-]+)=(.*)$/.exec(line);
		if (pair && current) current.set(pair[1] ?? "", pair[2] ?? "");
	}
	flush();
	return out;
}

export type AddressSource = "agent" | "lease" | "arp";

export interface AddressRow {
	iface: string;
	mac: string;
	protocol: "ipv4" | "ipv6";
	address: string;
	prefix: number;
	source: AddressSource;
}

/**
 * `virsh domifaddr` output. Further addresses of one interface come on lines whose name and MAC are `-`: they belong
 * to the interface above.
 */
export function parseDomifaddr(
	text: string,
	source: AddressSource,
): AddressRow[] {
	const rows: AddressRow[] = [];
	let iface = "";
	let mac = "";
	for (const line of text.split("\n")) {
		const match =
			/^\s*(\S+)\s+(\S+)\s+(ipv4|ipv6)\s+([0-9a-fA-F:.]+)\/(\d+)\s*$/.exec(
				line,
			);
		if (!match) continue;
		const [, name = "", hw = "", protocol = "", address = "", prefix = "0"] =
			match;
		if (name !== "-") iface = name;
		if (hw !== "-") mac = hw.toLowerCase();
		rows.push({
			iface,
			mac,
			protocol: protocol as AddressRow["protocol"],
			address,
			prefix: Number(prefix),
			source,
		});
	}
	return rows;
}

const SOURCE_RANK: Record<AddressSource, number> = {
	agent: 0,
	lease: 1,
	arp: 2,
};

function usable(row: AddressRow): boolean {
	const a = row.address.toLowerCase();
	if (row.protocol === "ipv4") {
		return (
			!a.startsWith("127.") && !a.startsWith("169.254.") && a !== "0.0.0.0"
		);
	}
	return a !== "::1" && a !== "::" && !/^fe[89ab]/.test(a);
}

/**
 * The address to show for a machine (L11): only rows of the machine's own adapters (`macs`), no loopback, no
 * link-local, the agent before the lease before arp, IPv4 before IPv6. An arp row has the prefix `/0`: it is accepted.
 */
export function pickAddress(
	rows: AddressRow[],
	macs: string | string[],
): { ip: string; source: AddressSource } | null {
	const wanted = new Set(
		(Array.isArray(macs) ? macs : [macs]).map((m) => m.toLowerCase()),
	);
	const best = rows
		.filter((r) => wanted.has(r.mac) && usable(r))
		.sort(
			(a, b) =>
				SOURCE_RANK[a.source] - SOURCE_RANK[b.source] ||
				(a.protocol === b.protocol ? 0 : a.protocol === "ipv4" ? -1 : 1),
		)[0];
	return best ? { ip: best.address, source: best.source } : null;
}

const NOT_CONNECTED = /Guest agent is not responding|agent is not connected/i;

export function createStats(virsh: Virsh, domains: Domains): StatsMethods {
	return {
		async stats() {
			const at = Date.now();
			const [text, rows] = await Promise.all([
				virsh.run(DOMSTATS_ARGS),
				listDomainRows(virsh),
			]);
			const uuids = new Map(rows.map((r) => [r.name, r.uuid]));
			const out: DomainStats[] = [];
			for (const stat of parseDomstats(text, at)) {
				const uuid = uuids.get(stat.name);
				if (!uuid) continue; // gone since the list
				let vcpus = 1;
				// Only an active domain needs its vCPU count (for the CPU percentage).
				if (stat.state !== 5) {
					try {
						vcpus = (await domains.definitionOf(stat.name)).vcpus || 1;
					} catch (error) {
						if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
							throw error;
						continue;
					}
				}
				out.push({ ...stat, uuid, vcpus });
			}
			return out;
		},

		async addresses(name) {
			const ref = await domainRef(virsh, name);
			const { state } = await domains.state(name);
			// A stopped domain has no address.
			if (state === "stopped") return null;
			const macs = (await domains.definitionOf(name)).nics.map((n) => n.mac);
			for (const source of ["agent", "lease", "arp"] as const) {
				const result = await virsh.raw([
					"domifaddr",
					"--domain",
					ref,
					"--source",
					source,
				]);
				// No agent, no NAT lease and an empty neighbour table are all normal.
				if (result.code !== 0) continue;
				const pick = pickAddress(parseDomifaddr(result.stdout, source), macs);
				if (pick) return pick;
			}
			return null;
		},

		async agentInfo(name) {
			const ref = await domainRef(virsh, name);
			const info = await virsh.raw([
				"guestinfo",
				"--domain",
				ref,
				"--os",
				"--hostname",
				"--timezone",
			]);
			if (info.code !== 0) {
				if (NOT_CONNECTED.test(info.stderr)) return null;
				// A stopped or missing domain is not "no agent".
				await domains.state(name);
				return null;
			}
			const lines = info.stdout
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => l !== "");
			const version = await virsh.raw([
				"qemu-agent-command",
				"--domain",
				ref,
				'{"execute":"guest-info"}',
			]);
			if (version.code === 0) {
				try {
					const parsed = JSON.parse(version.stdout) as {
						return?: { version?: unknown };
					};
					const v = parsed.return?.version;
					if (typeof v === "string" && /^[\w.+~-]{1,40}$/.test(v))
						lines.push(`agent.version : ${v}`);
				} catch {
					// not JSON: the version line is left out
				}
			}
			return lines;
		},
	};
}
