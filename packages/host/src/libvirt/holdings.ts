import { posix } from "node:path";
import { isVmDiskPool, type Machine, NeoError, vmVolumeRef } from "@neo/shared";
import type { KeptDefinition, VmDriver, VmKeptDefinitions } from "../ports.js";
import { isScratchVolume } from "./backup.js";
import { domainRef } from "./domains.js";
import {
	type ChainLink,
	chainOf,
	type DiskUse,
	hardDiskVolumes,
	sourceVmVolume,
	sourceVolume,
} from "./image-guard.js";
import { settledLimited } from "./limit.js";
import type { Virsh } from "./virsh.js";
import { type El, parseXml } from "./xml/edit.js";
import { NVRAM_DIR, SWTPM_DIR } from "./xml/firmware.js";

// HOLDINGS. What a machine "holds" is every volume that libvirt or QEMU may open for it, by any definition libvirt keeps for it, not
// only by the one `dumpxml --inactive` shows:
//   - the persistent definition (a start, libvirtd's start at boot, every operation on a stopped machine);
//   - the live definition of a machine that is not shut off (what QEMU has open now; it differs after a `define` of a running
//     machine, a hot-plug, or a revert);
//   - the definition stored with a managed save (`libvirt-guests` suspends machines this way when the box shuts down; the next start
//     restores it, with its disks);
//   - each snapshot: its `<domain>` and `<inactiveDomain>` (a revert brings them back and, for a running or memory snapshot, starts
//     QEMU with them), its external overlay files (a revert makes or opens them) and its memory file (QEMU loads it).
// The safety snapshot of auto-update keeps no definition in libvirt (`--no-metadata`): its saved definition is box 1's, and a revert
// defines it through the agent's audit and look like any other. A backup job opens only the disk it copies (held by the definition)
// and a scratch file that libvirt makes. Checkpoints are not used. A volume is held by every machine any of these name, together with
// the bases below each of its qcow2 disks. The pools are `neo-vms` (machine disks, overlays, memory files, backup scratch) and
// `neo-iso` (raw CD images in drives, never qcow2); the NAS pools do not exist on a second box.
//
// The agent of a second box keeps one promise with this (`vm-ops.ts`, FORMATS): nothing a machine holds is written, and every
// volume that is opened as qcow2 is looked at right before, under its lock. Every operation that opens a machine's disks looks at
// the disks of all its kept definitions; every operation that makes a volume for a machine locks it until a definition names it
// (`VolumeClaim`).

/** What the definitions of one machine name. */
export interface MachineFiles {
	/** The hard disks of the machine pool, as each definition opens them (a volume and format once). */
	disks: DiskUse[];
	/** Other files of the machine pool that libvirt keeps for the machine: the memory files of its snapshots. */
	files: string[];
	/** The images of the image library in its drives. */
	isos: string[];
}

const kids = (el: El, name: string): El[] =>
	el.children.filter((c): c is El => typeof c !== "string" && c.name === name);

function cdromVolumes(domain: El): string[] {
	const found: string[] = [];
	for (const devices of kids(domain, "devices"))
		for (const disk of kids(devices, "disk")) {
			if (disk.attrs.device !== "cdrom") continue;
			for (const source of kids(disk, "source")) {
				const volume = sourceVolume(source, "neo-iso");
				if (volume !== null) found.push(volume);
			}
		}
	return found;
}

/** The disks, files and images that a machine's kept definitions name (see HOLDINGS). */
export function machineFiles(defs: readonly KeptDefinition[]): MachineFiles {
	const disks = new Map<string, DiskUse>();
	const files = new Set<string>();
	const isos = new Set<string>();
	const addDisk = (d: DiskUse) => disks.set(`${d.volume}/${d.format}`, d);
	const addDomain = (domain: El) => {
		for (const d of hardDiskVolumes(domain)) addDisk(d);
		for (const v of cdromVolumes(domain)) isos.add(v);
	};
	for (const def of defs) {
		if (def.kind !== "snapshot") {
			addDomain(parseXml(def.xml));
			continue;
		}
		const root = parseXml(def.xml, "domainsnapshot");
		for (const domain of [
			...kids(root, "domain"),
			...kids(root, "inactiveDomain"),
		])
			addDomain(domain);
		for (const memory of kids(root, "memory")) {
			const volume = sourceVmVolume(memory);
			if (volume !== null) files.add(volume);
		}
		// the overlays of an external snapshot: libvirt makes them as qcow2 and a revert opens them as such
		for (const list of kids(root, "disks"))
			for (const disk of kids(list, "disk")) {
				if (disk.attrs.snapshot !== "external") continue;
				const type = kids(disk, "driver")[0]?.attrs.type ?? "qcow2";
				const format = type === "qcow2" || type === "raw" ? type : null;
				for (const source of kids(disk, "source")) {
					const volume = sourceVmVolume(source);
					if (volume !== null) addDisk({ volume, format });
				}
			}
	}
	return { disks: [...disks.values()], files: [...files], isos: [...isos] };
}

/** What the machines of a box hold (HOLDINGS). */
export interface Holdings {
	/** Every volume of the machine pools a machine holds (by `vmVolumeRef`, as everywhere below), with the machines that hold it. */
	vms: Map<string, Set<string>>;
	/** Every image of the image library in a drive, with the machines. */
	iso: Map<string, Set<string>>;
	/** Disks some definition opens as raw: their guests write them. */
	raw: Set<string>;
	/** Volumes some definition opens as qcow2 (a qcow2 disk, or a base its overlay says is qcow2). */
	qcow2: Set<string>;
	/** Volumes a machine that is not stopped holds: its guest may be writing them right now. */
	live: Set<string>;
	/**
	 * Machines that could not be read just now (a definition or the head of a chain would not come): what they hold is unknown, so
	 * nothing above says anything about them. The machine's name and a short reason. `assertReadable` is how a caller decides.
	 */
	unreadable: Map<string, string>;
}

/** How many machines `holdingsOf` reads at once: each is several `virsh` children and the head of every qcow2 disk. */
export const HOLDINGS_CONCURRENCY = 4;

/**
 * Refuses (UNAVAILABLE) when what a machine holds is not known and the operation could matter for it. With `machine` only that
 * machine counts: an operation that names a machine opens that machine's own disks, which are known when it can be read, and a
 * machine that cannot be read is not in its way. Without `machine` the operation names a volume or defines a machine, and the
 * unknown machine may hold that very volume (a base below a disk it cannot show), so any unreadable machine refuses it.
 */
export function assertReadable(
	h: Pick<Holdings, "unreadable">,
	scope?: { machine: string } | { volume: string },
): void {
	// The scratch copy of a backup is made by the backup call itself (`backupDisk`), under a name of a fixed form with the job's id: no
	// machine that could not be read just now can have held it, and the readable ones still answer for it. Removing it must work
	// whatever else is broken on the box (else a broken machine fills the pool with one copy of a disk per backup).
	if (scope && "volume" in scope && isScratchVolume(scope.volume)) return;
	const hit =
		scope && "machine" in scope
			? h.unreadable.has(scope.machine)
				? ([scope.machine, h.unreadable.get(scope.machine)] as const)
				: undefined
			: [...h.unreadable.entries()][0];
	if (!hit) return;
	throw new NeoError(
		"UNAVAILABLE",
		`The machine ${hit[0]} ${UNREADABLE_TEXT} (${hit[1]}), so it is not known what it holds. Try again in a moment; if it stays so, remove that machine`,
	);
}

/** What the refusal of `assertReadable` says (a caller that waits for a box to come back must not wait for this: it is not the connection). */
export const UNREADABLE_TEXT = "cannot be read just now";

const notFound = (error: unknown): boolean =>
	error instanceof NeoError && error.code === "NOT_FOUND";

/** A short reason for the owner: the words of a `NeoError`, never the text of a driver. */
const reasonOf = (error: unknown): string =>
	error instanceof NeoError ? error.message.slice(0, 120) : "it did not answer";

/**
 * What every machine of the box holds, from every definition libvirt keeps (stopped machines included). Machines are read a few at a
 * time (`HOLDINGS_CONCURRENCY`), and one that cannot be read is listed in `unreadable` instead of failing the answer for all: the
 * callers refuse what it can matter for (`assertReadable`). A half-read machine adds nothing to the maps.
 */
export async function holdingsOf(
	vm: Pick<VmDriver, "list" | "readVolume"> & VmKeptDefinitions,
	opts: { concurrency?: number } = {},
): Promise<Holdings> {
	const h: Holdings = {
		vms: new Map(),
		iso: new Map(),
		raw: new Set(),
		qcow2: new Set(),
		live: new Set(),
		unreadable: new Map(),
	};
	const add = (map: Map<string, Set<string>>, volume: string, by: string) => {
		const set = map.get(volume) ?? new Set<string>();
		set.add(by);
		map.set(volume, set);
	};
	const machines: Machine[] = await vm.list();
	// one walk per disk, shared by the machines that name it
	const chains = new Map<string, Promise<ChainLink[]>>();
	const chainFor = (volume: string, format: DiskUse["format"]) => {
		const key = `${volume}/${format}`;
		let links = chains.get(key);
		if (!links) {
			links = chainOf(vm, volume, format);
			chains.set(key, links);
		}
		return links;
	};
	const read = async (machine: Machine) => {
		let defs: KeptDefinition[];
		try {
			defs = await vm.definitions(machine.name);
		} catch (error) {
			// gone since the list was made
			if (notFound(error)) return null;
			throw error;
		}
		const files = machineFiles(defs);
		const disks = await Promise.all(
			files.disks.map(async ({ volume, format }) => ({
				volume,
				format,
				links: await chainFor(volume, format),
			})),
		);
		return { files, disks };
	};
	const answers = await settledLimited(
		machines,
		opts.concurrency ?? HOLDINGS_CONCURRENCY,
		read,
	);
	for (const [i, machine] of machines.entries()) {
		const answer = answers[i] as PromiseSettledResult<
			Awaited<ReturnType<typeof read>>
		>;
		if (answer.status === "rejected") {
			h.unreadable.set(machine.name, reasonOf(answer.reason));
			continue;
		}
		if (!answer.value) continue;
		const live = machine.state !== "stopped";
		const { files, disks } = answer.value;
		for (const { volume, format, links } of disks) {
			if (format !== "qcow2") h.raw.add(volume);
			for (const link of links) {
				if (!isVmDiskPool(link.pool)) continue;
				const ref = vmVolumeRef(link.pool, link.name);
				add(h.vms, ref, machine.name);
				if (link.qcow2) h.qcow2.add(ref);
				if (live) h.live.add(ref);
			}
		}
		for (const file of files.files) {
			add(h.vms, file, machine.name);
			if (live) h.live.add(file);
		}
		for (const iso of files.isos) add(h.iso, iso, machine.name);
	}
	return h;
}

/** The machines that hold a volume, by the holdings (`VmDriver.volumeHolders`). */
export function holdersIn(h: Holdings, pool: string, volume: string): string[] {
	// who holds a volume is a question about every machine: one that cannot be read may hold it
	assertReadable(h, { volume });
	const set = isVmDiskPool(pool)
		? h.vms.get(vmVolumeRef(pool, volume))
		: pool === "neo-iso"
			? h.iso.get(volume)
			: undefined;
	return [...(set ?? [])].sort();
}

/** The files of the UEFI variables and the TPM state that a `<domain>` names. */
function firmwarePathsIn(domain: El): string[] {
	const found: string[] = [];
	for (const os of kids(domain, "os"))
		for (const nvram of kids(os, "nvram")) {
			// `<nvram>path</nvram>`, or `<nvram type='file'><source file='path'/></nvram>` when it was defined that way
			for (const c of nvram.children)
				if (typeof c === "string") found.push(c.trim());
			for (const source of kids(nvram, "source"))
				if (source.attrs.file) found.push(source.attrs.file);
		}
	for (const devices of kids(domain, "devices"))
		for (const tpm of kids(devices, "tpm"))
			for (const backend of kids(tpm, "backend"))
				for (const source of kids(backend, "source"))
					if (source.attrs.path) found.push(source.attrs.path);
	return found.map((p) => posix.normalize(p));
}

/**
 * The machines of the box that own the UEFI variables file of `name` (`<name>_VARS.qcow2`) or the TPM folder of `uuid`
 * (`VmDriver.firmwareHolders`). libvirt gives a machine its NVRAM path once, from its name at that time, and writes it into the
 * definition; a rename keeps it. So the file belongs to every machine one of whose kept definitions names it (HOLDINGS), whatever that
 * machine is called now. The TPM folder goes by the UUID, unless a definition names a folder of its own. A machine that cannot be read
 * may own them: refused (UNAVAILABLE) unless one with another name is known to (the machine of the name itself is left out by a restore
 * over it, so it settles nothing).
 */
export async function firmwareHoldersOf(
	vm: Pick<VmDriver, "list"> & VmKeptDefinitions,
	who: { name: string; uuid: string },
): Promise<string[]> {
	const uuid = who.uuid.toLowerCase();
	const nvram = `${NVRAM_DIR}/${who.name}_VARS.qcow2`;
	const tpm = `${SWTPM_DIR}/${uuid}`;
	const machines = await vm.list();
	const answers = await settledLimited(
		machines,
		HOLDINGS_CONCURRENCY,
		async (m) => {
			if (m.name === who.name || m.id.toLowerCase() === uuid) return true;
			let defs: KeptDefinition[];
			try {
				defs = await vm.definitions(m.name);
			} catch (error) {
				if (notFound(error)) return false;
				throw error;
			}
			return defs
				.flatMap((def) => {
					if (def.kind !== "snapshot") return [parseXml(def.xml)];
					const root = parseXml(def.xml, "domainsnapshot");
					return [...kids(root, "domain"), ...kids(root, "inactiveDomain")];
				})
				.flatMap(firmwarePathsIn)
				.some((p) => p === nvram || p === tpm || p.startsWith(`${tpm}/`));
		},
	);
	const holders: string[] = [];
	const unreadable = new Map<string, string>();
	for (const [i, m] of machines.entries()) {
		const answer = answers[i] as PromiseSettledResult<boolean>;
		if (answer.status === "rejected")
			unreadable.set(m.name, reasonOf(answer.reason));
		else if (answer.value) holders.push(m.name);
	}
	if (holders.every((name) => name === who.name))
		assertReadable({ unreadable });
	return holders.sort();
}

/** Every definition libvirt keeps for a machine (the real driver's `definitions`). */
export async function readKeptDefinitions(
	virsh: Virsh,
	name: string,
): Promise<KeptDefinition[]> {
	const ref = await domainRef(virsh, name);
	const [persistent, info, snapshots] = await Promise.all([
		virsh.run(["dumpxml", "--domain", ref, "--inactive"]),
		virsh.run(["dominfo", "--domain", ref]),
		virsh.run(["snapshot-list", "--domain", ref, "--name"]),
	]);
	const out: KeptDefinition[] = [{ kind: "persistent", xml: persistent }];
	if (!/^State:\s+shut off\s*$/m.test(info))
		out.push({
			kind: "live",
			xml: await virsh.run(["dumpxml", "--domain", ref]),
		});
	if (/^Managed save:\s+yes\s*$/m.test(info))
		out.push({
			kind: "managed-save",
			xml: await virsh.run(["managedsave-dumpxml", "--domain", ref]),
		});
	for (const snapshot of snapshots
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "")) {
		try {
			out.push({
				kind: "snapshot",
				xml: await virsh.run([
					"snapshot-dumpxml",
					"--domain",
					ref,
					"--snapshotname",
					snapshot,
				]),
			});
		} catch (error) {
			// deleted between the list and the read
			if (!notFound(error)) throw error;
		}
	}
	return out;
}
