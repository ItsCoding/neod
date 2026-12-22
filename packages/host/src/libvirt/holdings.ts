import { type Machine, NeoError } from "@neo/shared";
import type { KeptDefinition, VmDriver, VmKeptDefinitions } from "../ports.js";
import { domainRef } from "./domains.js";
import {
	type ChainLink,
	chainOf,
	type DiskUse,
	hardDiskVolumes,
	sourceVolume,
} from "./image-guard.js";
import type { Virsh } from "./virsh.js";
import { type El, parseXml } from "./xml/edit.js";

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
			const volume = sourceVolume(memory, "neo-vms");
			if (volume !== null) files.add(volume);
		}
		// the overlays of an external snapshot: libvirt makes them as qcow2 and a revert opens them as such
		for (const list of kids(root, "disks"))
			for (const disk of kids(list, "disk")) {
				if (disk.attrs.snapshot !== "external") continue;
				const type = kids(disk, "driver")[0]?.attrs.type ?? "qcow2";
				const format = type === "qcow2" || type === "raw" ? type : null;
				for (const source of kids(disk, "source")) {
					const volume = sourceVolume(source, "neo-vms");
					if (volume !== null) addDisk({ volume, format });
				}
			}
	}
	return { disks: [...disks.values()], files: [...files], isos: [...isos] };
}

/** What the machines of a box hold (HOLDINGS). */
export interface Holdings {
	/** Every volume of the machine pool a machine holds, with the machines that hold it. */
	vms: Map<string, Set<string>>;
	/** Every image of the image library in a drive, with the machines. */
	iso: Map<string, Set<string>>;
	/** Disks some definition opens as raw: their guests write them. */
	raw: Set<string>;
	/** Volumes some definition opens as qcow2 (a qcow2 disk, or a base its overlay says is qcow2). */
	qcow2: Set<string>;
	/** Volumes a machine that is not stopped holds: its guest may be writing them right now. */
	live: Set<string>;
}

const notFound = (error: unknown): boolean =>
	error instanceof NeoError && error.code === "NOT_FOUND";

/** What every machine of the box holds, from every definition libvirt keeps (stopped machines included). */
export async function holdingsOf(
	vm: Pick<VmDriver, "list" | "readVolume"> & VmKeptDefinitions,
): Promise<Holdings> {
	const h: Holdings = {
		vms: new Map(),
		iso: new Map(),
		raw: new Set(),
		qcow2: new Set(),
		live: new Set(),
	};
	const add = (map: Map<string, Set<string>>, volume: string, by: string) => {
		const set = map.get(volume) ?? new Set<string>();
		set.add(by);
		map.set(volume, set);
	};
	const machines: Machine[] = await vm.list();
	const defs = await Promise.all(
		machines.map((m) =>
			vm.definitions(m.name).catch((error: unknown) => {
				// gone since the list was made
				if (notFound(error)) return [] as KeptDefinition[];
				throw error;
			}),
		),
	);
	const chains = new Map<string, ChainLink[]>();
	for (const [i, machine] of machines.entries()) {
		const live = machine.state !== "stopped";
		const files = machineFiles(defs[i] ?? []);
		for (const { volume, format } of files.disks) {
			if (format !== "qcow2") h.raw.add(volume);
			const key = `${volume}/${format}`;
			let links = chains.get(key);
			if (!links) {
				links = await chainOf(vm, volume, format);
				chains.set(key, links);
			}
			for (const link of links) {
				add(h.vms, link.name, machine.name);
				if (link.qcow2) h.qcow2.add(link.name);
				if (live) h.live.add(link.name);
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
	const set =
		pool === "neo-vms"
			? h.vms.get(volume)
			: pool === "neo-iso"
				? h.iso.get(volume)
				: undefined;
	return [...(set ?? [])].sort();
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
