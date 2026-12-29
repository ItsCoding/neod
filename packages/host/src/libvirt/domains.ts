import {
	type Disk,
	type Machine,
	type MachineDetail,
	type MachineState,
	NeoError,
	type OffReason,
	type OsFamily,
	type PausedReason,
	type PowerAction,
	type SnapshotSupport,
	slotOfPool,
} from "@neo/shared";
import { type ParsedDomain, parseDomainXml, parseDomstate } from "./parse.js";
import { assertDomainName, isAmbiguousDomainRef, type Virsh } from "./virsh.js";
import { editDomain, stripBackingStore } from "./xml/edit.js";

export interface DomainRow {
	uuid: string;
	name: string;
}

/** `virsh list --all --uuid --name`: one `<uuid> <name>` per line (a name may contain spaces). */
export function parseDomainList(output: string): DomainRow[] {
	const rows: DomainRow[] = [];
	for (const line of output.split("\n")) {
		const match =
			/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) (.+)$/i.exec(
				line.trimEnd(),
			);
		if (match?.[1] && match[2]) rows.push({ uuid: match[1], name: match[2] });
	}
	return rows;
}

export async function listDomainRows(virsh: Virsh): Promise<DomainRow[]> {
	return parseDomainList(
		await virsh.run(["list", "--all", "--uuid", "--name"]),
	);
}

/**
 * What goes after `--domain`. virsh reads a number as a domain id and a UUID as a UUID before it tries a name, so
 * for a name that looks like either the domain's own UUID is used instead.
 */
export async function domainRef(virsh: Virsh, name: string): Promise<string> {
	assertDomainName(name);
	if (!isAmbiguousDomainRef(name)) return name;
	const hit = (await listDomainRows(virsh)).find((row) => row.name === name);
	if (!hit)
		throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
	return hit.uuid;
}

const NO_SNAPSHOTS: SnapshotSupport = {
	strategy: "none",
	offline: { allowed: false, reason: "Snapshots are not available" },
	live: {
		allowed: false,
		reason: "Snapshots are not available",
		includesMemory: false,
	},
	warnings: [],
};

const LINUX_VENDORS = [
	"debian.org",
	"ubuntu.com",
	"fedoraproject.org",
	"redhat.com",
	"centos.org",
	"opensuse.org",
	"archlinux.org",
	"alpinelinux.org",
	"almalinux.org",
	"rockylinux.org",
	"gentoo.org",
	"linuxmint.com",
	"kernel.org",
];

function osOf(parsed: ParsedDomain): { family: OsFamily; label: string } {
	if (parsed.neo) {
		if (parsed.neo.preset === "linux")
			return { family: "linux", label: "Linux" };
		if (parsed.neo.preset === "windows11")
			return { family: "windows", label: "Windows 11" };
		return { family: "other", label: "Other" };
	}
	const id = parsed.osInfoId;
	const match = id ? /^https?:\/\/([^/]+)\/(.+)$/.exec(id) : null;
	if (match?.[1] && match[2]) {
		const host = match[1];
		const label = match[2]
			.split("/")
			.filter(Boolean)
			.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
			.join(" ");
		const family: OsFamily =
			host === "microsoft.com" || host.endsWith(".microsoft.com")
				? "windows"
				: LINUX_VENDORS.some((v) => host.endsWith(v))
					? "linux"
					: "other";
		return { family, label };
	}
	return { family: "other", label: "Unknown OS" };
}

function sizesOf(output: string): { capacity: number; allocation: number } {
	const capacity = /^Capacity:\s+(\d+)/m.exec(output)?.[1];
	const allocation = /^Allocation:\s+(\d+)/m.exec(output)?.[1];
	return {
		capacity: Number(capacity ?? 0),
		allocation: Number(allocation ?? 0),
	};
}

const SAFE_VOLUME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

export interface DomainSnapshotData {
	parsed: ParsedDomain;
	state: MachineState;
	pausedReason: PausedReason | null;
	offReason?: OffReason;
	autostart: boolean;
	/** Its memory was saved when it went off (`libvirt-guests` at a shutdown of the host): the next start goes on from there. */
	managedSave: boolean;
	disks: Disk[];
}

/** What the disks on data disks can grow to: that is not promised by the machine storage. */
export const onDataDisks = (
	disks: Pick<Disk, "pool" | "capacityBytes">[],
): number =>
	disks.reduce((sum, d) => sum + (slotOfPool(d.pool) ? d.capacityBytes : 0), 0);

export function toMachine(
	data: Omit<DomainSnapshotData, "managedSave">,
): Machine {
	const { parsed, disks } = data;
	const writable = disks.filter((d) => !d.readonly);
	const dataDiskBytes = onDataDisks(writable);
	return {
		id: parsed.uuid,
		name: parsed.name,
		title: parsed.title,
		managed: parsed.neo !== null,
		preset: parsed.neo?.preset ?? null,
		os: osOf(parsed),
		state: data.state,
		pausedReason: data.pausedReason,
		...(data.offReason ? { offReason: data.offReason } : {}),
		busy: null,
		vcpus: parsed.vcpus,
		memoryMiB: Math.round(parsed.currentMemoryKiB / 1024),
		maxMemoryMiB: Math.round(parsed.memoryKiB / 1024),
		diskCapacityBytes: writable.reduce((sum, d) => sum + d.capacityBytes, 0),
		...(dataDiskBytes > 0 ? { dataDiskBytes } : {}),
		diskAllocationBytes: writable.reduce(
			(sum, d) => sum + d.allocationBytes,
			0,
		),
		ip: null,
		ipSource: null,
		autostart: data.autostart,
		firmware: parsed.firmware,
		tpm: parsed.tpm,
		startedAt: null,
		stoppedAt: null,
		cpuPercent: null,
		memoryUsedMiB: null,
		box: "local",
		offline: false,
	};
}

export function toDetail(
	data: DomainSnapshotData,
	extra: {
		pendingRestart?: MachineDetail["pendingRestart"];
		/** The saved setting of a running machine (its live XML says what the machine has now). */
		clipboard?: boolean;
		/** Of a machine that runs or has its memory saved: what it goes on with, and what its saved definition says. */
		freedMemory?: MachineDetail["freedMemory"];
		snapshotCount?: number;
		snapshots?: SnapshotSupport;
	} = {},
): MachineDetail {
	const { parsed } = data;
	return {
		...toMachine(data),
		arch: parsed.arch,
		machineType: parsed.machineType,
		cpuModel: parsed.cpuModel,
		disks: data.disks,
		cdroms: parsed.cdroms.map((c) => ({
			target: c.target,
			bus: c.bus,
			image: c.image,
			path: c.path,
		})),
		nics: parsed.nics.map((n) => ({
			mac: n.mac,
			model: n.model,
			source: n.source,
			hostDevice: n.hostDevice,
		})),
		keymap: parsed.keymap,
		video: parsed.video,
		clipboard: extra.clipboard ?? parsed.vdagent,
		bootOrder: parsed.bootOrder,
		pendingRestart: extra.pendingRestart ?? [],
		freedMemory: extra.freedMemory ?? {
			now: parsed.freedMemory === "on",
			next: parsed.freedMemory === "on",
		},
		snapshots: extra.snapshots ?? NO_SNAPSHOTS,
		snapshotCount: extra.snapshotCount ?? 0,
	};
}

export interface Domains {
	listDomains(): Promise<Machine[]>;
	/** Null when no such domain exists. */
	getDomain(name: string): Promise<DomainSnapshotData | null>;
	power(name: string, action: PowerAction): Promise<void>;
	/** The current state of a domain (NOT_FOUND when missing). */
	state(
		name: string,
	): Promise<{ state: MachineState; pausedReason: PausedReason | null }>;
	/**
	 * The size of one disk, read now. Unlike the machine view, it never turns a failed read into 0: it throws (a safety
	 * check that compares against the size must not run on a guess).
	 */
	measureDisk(
		name: string,
		target: string,
	): Promise<{ capacity: number; allocation: number }>;
	/** The parsed definition (cached for a minute; NOT_FOUND when missing). */
	definitionOf(name: string): Promise<ParsedDomain>;
	/** Drops the cached definition of one domain (an event or an edit), or of all when `name` is omitted. */
	invalidate(name?: string): void;
}

const CACHE_MS = 60_000;
const LIST_CONCURRENCY = 4;

export function createDomains(
	virsh: Virsh,
	opts: { clock?: () => number } = {},
): Domains {
	const clock = opts.clock ?? Date.now;
	const cache = new Map<string, { at: number; parsed: ParsedDomain }>();

	async function definition(
		name: string,
		ref: string,
		fresh: boolean,
	): Promise<ParsedDomain> {
		const hit = cache.get(name);
		if (!fresh && hit && clock() - hit.at < CACHE_MS) return hit.parsed;
		const parsed = parseDomainXml(
			await virsh.run(["dumpxml", "--domain", ref]),
		);
		cache.set(name, { at: clock(), parsed });
		return parsed;
	}

	/** Reads the size of one disk (`vol-info` when stopped, `domblkinfo` when active); throws when libvirt cannot say. */
	async function measure(
		d: ParsedDomain["disks"][number],
		ref: string,
		active: boolean,
	): Promise<{ capacity: number; allocation: number }> {
		const useVolume =
			!active &&
			d.pool !== null &&
			d.volume !== null &&
			SAFE_VOLUME.test(d.volume);
		if (useVolume && d.format === "raw") {
			// A raw disk is as large as its file. libvirt's capacity is what the first bytes look like to it, and a guest writes them.
			const dump = await virsh.run([
				"vol-dumpxml",
				"--pool",
				d.pool as string,
				"--vol",
				d.volume as string,
			]);
			const field = (name: string): number =>
				Number(
					new RegExp(`<${name}[^>]*>(\\d+)</${name}>`).exec(dump)?.[1] ?? 0,
				);
			return {
				capacity: field("physical") || field("capacity"),
				allocation: field("allocation"),
			};
		}
		const out = useVolume
			? await virsh.run([
					"vol-info",
					"--pool",
					d.pool as string,
					"--vol",
					d.volume as string,
					"--bytes",
				])
			: await virsh.run(["domblkinfo", "--domain", ref, "--device", d.target]);
		return sizesOf(out);
	}

	async function readDisks(
		parsed: ParsedDomain,
		ref: string,
		active: boolean,
	): Promise<Disk[]> {
		const disks: Disk[] = [];
		for (const d of parsed.disks) {
			let capacity = 0;
			let allocation = 0;
			if (!d.readonly) {
				try {
					({ capacity, allocation } = await measure(d, ref, active));
				} catch (error) {
					// A foreign disk that cannot be measured (a missing file) counts as 0; a gone domain is not hidden.
					if (
						error instanceof NeoError &&
						error.code === "NOT_FOUND" &&
						/domain/i.test(error.message)
					)
						throw error;
				}
			}
			disks.push({
				target: d.target,
				bus: d.bus,
				pool: d.pool,
				volume: d.volume,
				path: d.path,
				format: d.format,
				capacityBytes: capacity,
				allocationBytes: allocation,
				readonly: d.readonly,
			});
		}
		return disks;
	}

	async function snapshotOf(
		name: string,
		fresh: boolean,
	): Promise<DomainSnapshotData> {
		const ref = await domainRef(virsh, name);
		const [state, parsed, info] = await Promise.all([
			virsh.run(["domstate", "--domain", ref, "--reason"]),
			definition(name, ref, fresh),
			virsh.run(["dominfo", "--domain", ref]),
		]);
		const { state: s, pausedReason, offReason } = parseDomstate(state);
		const disks = await readDisks(parsed, ref, s !== "stopped");
		return {
			parsed,
			state: s,
			pausedReason,
			...(offReason ? { offReason } : {}),
			autostart: /^Autostart:\s+enable/m.test(info),
			managedSave: /^Managed save:\s+yes/m.test(info),
			disks,
		};
	}

	/**
	 * Sets or clears the one-shot `<neo:resetNvram>` flag in the persistent definition; one retry. A flag that stays
	 * set wipes the boot entries on every later start, so a failure is reported, never swallowed.
	 */
	async function writeResetFlag(ref: string, on: boolean): Promise<void> {
		let failure: unknown;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const xml = await virsh.run(["dumpxml", "--domain", ref, "--inactive"]);
				const edited = stripBackingStore(
					editDomain(xml, (doc) => doc.setResetNvram(on)),
				);
				await virsh.run(["define", "--file", "/dev/stdin"], { input: edited });
				return;
			} catch (error) {
				failure = error;
			}
		}
		throw failure;
	}

	return {
		invalidate(name) {
			if (name === undefined) cache.clear();
			else cache.delete(name);
		},

		async measureDisk(name, target) {
			const ref = await domainRef(virsh, name);
			const { state } = parseDomstate(
				await virsh.run(["domstate", "--domain", ref, "--reason"]),
			);
			const parsed = await definition(name, ref, true);
			const disk = parsed.disks.find((d) => d.target === target);
			if (!disk)
				throw new NeoError("NOT_FOUND", `${name} has no disk ${target}`);
			const size = await measure(disk, ref, state !== "stopped");
			// libvirt reports 0 for a disk it cannot measure: that is no size.
			if (size.capacity < 1)
				throw new NeoError(
					"UNAVAILABLE",
					`The size of disk ${target} could not be read`,
				);
			return size;
		},

		async definitionOf(name) {
			const ref = await domainRef(virsh, name);
			return definition(name, ref, false);
		},

		async state(name) {
			const ref = await domainRef(virsh, name);
			return parseDomstate(
				await virsh.run(["domstate", "--domain", ref, "--reason"]),
			);
		},

		async getDomain(name) {
			assertDomainName(name);
			try {
				return await snapshotOf(name, true);
			} catch (error) {
				if (error instanceof NeoError && error.code === "NOT_FOUND")
					return null;
				throw error;
			}
		},

		async listDomains() {
			const rows = await listDomainRows(virsh);
			const seen = new Set(rows.map((r) => r.name));
			for (const name of cache.keys()) if (!seen.has(name)) cache.delete(name);
			const machines: (Machine | null)[] = new Array(rows.length).fill(null);
			let next = 0;
			const worker = async (): Promise<void> => {
				for (;;) {
					const i = next++;
					const row = rows[i];
					if (!row) return;
					try {
						// The uuid addresses the domain: no name can be mistaken for an id.
						const ref = row.uuid;
						const [state, parsed, info] = await Promise.all([
							virsh.run(["domstate", "--domain", ref, "--reason"]),
							definition(row.name, ref, false),
							virsh.run(["dominfo", "--domain", ref]),
						]);
						const { state: s, pausedReason, offReason } = parseDomstate(state);
						const disks = await readDisks(parsed, ref, s !== "stopped");
						machines[i] = toMachine({
							parsed,
							state: s,
							pausedReason,
							...(offReason ? { offReason } : {}),
							autostart: /^Autostart:\s+enable/m.test(info),
							disks,
						});
					} catch (error) {
						// The domain went away between the list and the read.
						if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
							throw error;
					}
				}
			};
			await Promise.all(
				Array.from({ length: Math.min(LIST_CONCURRENCY, rows.length) }, worker),
			);
			return machines.filter((m): m is Machine => m !== null);
		},

		async power(name, action) {
			const ref = await domainRef(virsh, name);
			const { state } = parseDomstate(
				await virsh.run(["domstate", "--domain", ref, "--reason"]),
			);
			const running = state === "running";
			switch (action) {
				case "start": {
					if (state !== "stopped")
						throw new NeoError("CONFLICT", `${name} is already running`);
					// After a Secure Boot switch the stored variables do not fit: start once with a fresh NVRAM.
					const reset = (await definition(name, ref, true)).neo?.resetNvram;
					if (!reset) {
						await virsh.run(["start", "--domain", ref]);
						break;
					}
					// The flag is cleared BEFORE the start: if that fails, the machine does not start (nothing is wiped, and the
					// owner sees why). Cleared after the start, a failure left the flag behind and every later start reset the
					// NVRAM and lost the boot entries.
					try {
						await writeResetFlag(ref, false);
					} catch (error) {
						cache.delete(name);
						throw new NeoError(
							"UNAVAILABLE",
							`${name} was not started: its boot entries are due to be reset once, and that mark could not be cleared first (${error instanceof Error ? error.message : String(error)})`,
						);
					}
					cache.delete(name);
					try {
						await virsh.run(["start", "--domain", ref, "--reset-nvram"]);
					} catch (error) {
						// The reset did not happen: keep the mark so the next start does it.
						await writeResetFlag(ref, true).catch(() => {});
						cache.delete(name);
						throw error;
					}
					break;
				}
				case "shutdown":
					if (!running)
						throw new NeoError("CONFLICT", `${name} is not running`);
					await virsh.run(["shutdown", "--domain", ref, "--mode", "acpi"]);
					break;
				case "reboot":
					if (!running)
						throw new NeoError("CONFLICT", `${name} is not running`);
					await virsh.run(["reboot", "--domain", ref, "--mode", "acpi"]);
					break;
				case "forceOff":
					if (state === "stopped")
						throw new NeoError("CONFLICT", `${name} is not running`);
					await virsh.run(["destroy", "--domain", ref]);
					break;
				case "pause":
					if (!running)
						throw new NeoError("CONFLICT", `${name} is not running`);
					await virsh.run(["suspend", "--domain", ref]);
					break;
				case "resume":
					if (state !== "paused")
						throw new NeoError("CONFLICT", `${name} is not paused`);
					await virsh.run(["resume", "--domain", ref]);
					break;
			}
			cache.delete(name);
		},
	};
}
