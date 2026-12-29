import {
	DiskBus,
	DiskTarget,
	DriveTarget,
	type HardwareField,
	HardwarePatch,
	type HardwareResult,
	ImageRef,
	isNasPool,
	isVmDiskPool,
	type MachineDetail,
	NeoError,
	type NetworkChoice,
	type PoolName,
} from "@neo/shared";
import type { VmCapabilities, VmDriver } from "../ports.js";
import { type Domains, domainRef } from "./domains.js";
import { type ParsedDomain, parseDomainXml } from "./parse.js";
import { pendingFromParsed } from "./pending.js";
import type { ImageLook } from "./storage.js";
import type { Virsh } from "./virsh.js";
import { cdromBus, cdromDeviceXml, diskDeviceXml } from "./xml/build.js";
import { editDomain, stripBackingStore } from "./xml/edit.js";

const MIB = 2 ** 20;
const GIB = 2 ** 30;

type HardwareMethods = Pick<
	VmDriver,
	"updateHardware" | "expandDisk" | "addDisk" | "setCdrom" | "materializeNvram"
>;

export interface Hardware extends HardwareMethods {
	/**
	 * What a running machine still waits for: the fields where it differs from its saved definition, and the memory
	 * that is asked of it (the balloon target; the live value only follows once the guest answers).
	 */
	runtimeDiff(name: string): Promise<{
		pendingRestart: HardwareField[];
		memoryMiB: number;
		/** The saved clipboard setting (the live machine has it only once `clipboard` is no longer pending). */
		clipboard: boolean;
		freedMemory: NonNullable<MachineDetail["freedMemory"]>;
	}>;
}

export interface HardwareDeps {
	virsh: Virsh;
	domains: Domains;
	storage: Pick<
		VmDriver,
		"createVolume" | "deleteVolume" | "volumes" | "resizeVolume"
	> &
		Pick<ImageLook, "lookAtImage">;
	capabilities: () => Promise<VmCapabilities>;
}

function invalid(message: string): never {
	throw new NeoError("INVALID", message);
}
function conflict(message: string): never {
	throw new NeoError("CONFLICT", message);
}

const sizeText = (bytes: number): string =>
	bytes >= GIB
		? `${Number((bytes / GIB).toFixed(2))} GiB`
		: `${Number((bytes / MIB).toFixed(2))} MiB`;

const mib = (kib: number): number => Math.round(kib / 1024);

/** `vdb`, `vdc`, ... or `sdb`, `sdc`, ...: the first letter after `a` that no disk or drive uses. */
function nextTarget(prefix: "vd" | "sd", used: Set<string>): string {
	for (let i = 0; i < 26; i++) {
		const target = `${prefix}${String.fromCharCode(97 + i)}`;
		if (!used.has(target)) return target;
	}
	for (let i = 0; i < 26; i++)
		for (let j = 0; j < 26; j++) {
			const target = `${prefix}${String.fromCharCode(97 + i)}${String.fromCharCode(97 + j)}`;
			if (!used.has(target)) return target;
		}
	return conflict("This machine has no free disk slot left");
}

export function createHardware(deps: HardwareDeps): Hardware {
	const { virsh, domains, storage } = deps;

	const inactiveXml = (ref: string) =>
		virsh.run(["dumpxml", "--domain", ref, "--inactive"]);

	/** Every target (disks and CD drives) of the saved definition and of the running one. */
	const targetsOf = (...parsed: ParsedDomain[]): Set<string> =>
		new Set(
			parsed.flatMap((p) => [
				...p.disks.map((d) => d.target),
				...p.cdroms.map((c) => c.target),
			]),
		);

	/** The saved definition with `edit` applied, as the XML to define again (same UUID, no backing chains: L5). */
	const redefine = async (
		name: string,
		xml: string,
		edit: Parameters<typeof editDomain>[1],
	) => {
		const edited = stripBackingStore(editDomain(xml, edit));
		await virsh.run(["define", "--file", "/dev/stdin"], { input: edited });
		domains.invalidate(name);
	};

	async function pendingOf(
		ref: string,
		live: ParsedDomain | null,
	): Promise<HardwareField[]> {
		if (!live) return [];
		const saved = parseDomainXml(await inactiveXml(ref));
		return pendingFromParsed(live, saved);
	}

	return {
		async runtimeDiff(name) {
			const ref = await domainRef(virsh, name);
			const live = parseDomainXml(
				await virsh.run(["dumpxml", "--domain", ref]),
			);
			const saved = parseDomainXml(await inactiveXml(ref));
			return {
				pendingRestart: pendingFromParsed(live, saved),
				memoryMiB: mib(saved.currentMemoryKiB),
				clipboard: saved.vdagent,
				freedMemory: {
					now: live.freedMemory === "on",
					next: saved.freedMemory === "on",
				},
			};
		},

		async updateHardware(name, patchIn): Promise<HardwareResult> {
			const checked = HardwarePatch.safeParse(patchIn);
			if (!checked.success)
				invalid(checked.error.issues[0]?.message ?? "Invalid hardware change");
			const patch = checked.data;
			const ref = await domainRef(virsh, name);
			const { state } = await domains.state(name);
			const active = state !== "stopped";
			const savedXml = await inactiveXml(ref);
			const saved = parseDomainXml(savedXml);
			const live = active
				? parseDomainXml(await virsh.run(["dumpxml", "--domain", ref]))
				: null;

			// Everything that can be refused is refused before libvirt is changed.
			const savedMax = mib(saved.memoryKiB);
			const nextMax = patch.maxMemoryMiB ?? savedMax;
			const nextMem = patch.memoryMiB ?? mib(saved.currentMemoryKiB);
			if (nextMem > nextMax)
				invalid("The memory must not be above the maximum memory");
			if (live && patch.memoryMiB !== undefined) {
				if (patch.memoryMiB > mib(live.memoryKiB))
					invalid("Raise the maximum first; it applies after a restart");
			}
			if (patch.network) {
				const mac = patch.network.mac.toLowerCase();
				if (!saved.nics.some((n) => n.mac.toLowerCase() === mac))
					throw new NeoError(
						"NOT_FOUND",
						"This machine has no such network adapter",
					);
				if (patch.network.source.kind === "bridge") {
					const caps = await deps.capabilities();
					if (!caps.bridges.includes(patch.network.source.bridge))
						conflict(
							"The LAN bridge is not set up on this host; choose the NAT network",
						);
				}
			}
			if (patch.secureBoot) {
				if (saved.firmware === "bios")
					invalid("Secure Boot needs UEFI firmware");
				if (saved.arch !== "x86_64")
					conflict("Secure Boot is only available on x86_64 machines");
				if (active) conflict("Shut the machine down to change Secure Boot");
			}

			const needsDefine =
				patch.bootOrder ||
				patch.keymap ||
				patch.video ||
				patch.network ||
				patch.secureBoot ||
				patch.clipboard !== undefined;
			const edit: Parameters<typeof editDomain>[1] = (doc) => {
				if (patch.bootOrder) doc.setBootOrder(patch.bootOrder);
				if (patch.keymap) doc.setKeymap(patch.keymap);
				if (patch.video) doc.setVideo(patch.video);
				if (patch.network) {
					const source: NetworkChoice = patch.network.source;
					doc.setNic(
						patch.network.mac,
						source.kind === "bridge"
							? { kind: "bridge", bridge: source.bridge }
							: { kind: "nat" },
					);
				}
				if (patch.secureBoot) {
					doc.setLoader("x86_64", patch.secureBoot.enabled);
					doc.setResetNvram(true);
				}
				if (patch.clipboard !== undefined) doc.setClipboard(patch.clipboard);
			};
			// A dry run: an edit that cannot be made (no VNC display, a foreign machine) fails here.
			if (needsDefine) editDomain(savedXml, edit);

			if (needsDefine) await redefine(name, savedXml, edit);

			if (patch.vcpus !== undefined) {
				const count = String(patch.vcpus);
				await virsh.run([
					"setvcpus",
					"--domain",
					ref,
					"--count",
					count,
					"--config",
					"--maximum",
				]);
				await virsh.run([
					"setvcpus",
					"--domain",
					ref,
					"--count",
					count,
					"--config",
				]);
			}

			const setMax = () =>
				virsh.run([
					"setmaxmem",
					"--domain",
					ref,
					"--size",
					`${patch.maxMemoryMiB}M`,
					"--config",
				]);
			const setMem = () =>
				virsh.run([
					"setmem",
					"--domain",
					ref,
					"--size",
					`${patch.memoryMiB}M`,
					"--config",
					...(active ? ["--live"] : []),
				]);
			if (patch.maxMemoryMiB !== undefined && patch.memoryMiB !== undefined) {
				// The maximum goes up before the memory does, and down after it.
				if (patch.maxMemoryMiB >= savedMax) {
					await setMax();
					await setMem();
				} else {
					await setMem();
					await setMax();
				}
			} else if (patch.maxMemoryMiB !== undefined) {
				await setMax();
			} else if (patch.memoryMiB !== undefined) {
				await setMem();
			}

			if (patch.autostart !== undefined)
				await virsh.run([
					"autostart",
					"--domain",
					ref,
					...(patch.autostart ? [] : ["--disable"]),
				]);
			domains.invalidate(name);

			const appliedLive = Object.entries(patch)
				.filter(([, value]) => value !== undefined)
				.map(([key]) => key)
				.filter((key) => !active || key === "autostart" || key === "memoryMiB");
			const freshLive = active
				? parseDomainXml(await virsh.run(["dumpxml", "--domain", ref]))
				: null;
			return {
				appliedLive,
				pendingRestart: await pendingOf(ref, freshLive),
			};
		},

		async materializeNvram(name) {
			const ref = await domainRef(virsh, name);
			const { state } = await domains.state(name);
			if (state !== "stopped") conflict("Shut the machine down first");
			const xml = await inactiveXml(ref);
			const saved = parseDomainXml(xml);
			if (saved.firmware === "bios") return;
			if (saved.arch === "other")
				conflict("Only x86_64 and aarch64 machines have UEFI variables");
			// libvirt makes the NVRAM file from the template at the first start. Paused, the guest never runs a single
			// instruction, so the disks and the variables stay as they were.
			await virsh.run(["start", "--domain", ref, "--paused"]);
			try {
				await virsh.run(["destroy", "--domain", ref]);
			} finally {
				domains.invalidate(name);
			}
			// The file is the machine's own now: the template is the stock one (the machine this one was copied from may go).
			const arch = saved.arch;
			await redefine(name, xml, (doc) =>
				doc.setLoader(arch, saved.firmware === "uefi-secure"),
			);
		},

		async expandDisk(name, target, newBytes) {
			if (!DiskTarget.safeParse(target).success) invalid("Invalid disk name");
			if (!Number.isSafeInteger(newBytes) || newBytes < 1)
				invalid("Invalid size");
			const ref = await domainRef(virsh, name);
			const data = await domains.getDomain(name);
			if (!data)
				throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
			const disk = data.disks.find((d) => d.target === target);
			if (!disk)
				throw new NeoError("NOT_FOUND", `${name} has no disk ${target}`);
			if (disk.readonly) invalid("A read-only disk cannot be expanded");
			// L6: blockresize and vol-resize both accept a shrink without a word. The size is read strictly here: the
			// machine view shows a disk libvirt could not measure as 0, and a comparison against that would let a shrink through.
			const before = (await domains.measureDisk(name, target)).capacity;
			if (newBytes <= before)
				invalid(`The new size must be larger than ${sizeText(before)}`);
			const sizeArg = `${newBytes}b`;
			if (data.state !== "stopped") {
				await virsh.run([
					"blockresize",
					"--domain",
					ref,
					"--path",
					target,
					"--size",
					sizeArg,
				]);
			} else {
				if (!disk.pool || !disk.volume)
					conflict("Only disks in the neod storage can be expanded");
				// the format the definition says, never what the file looks like (a guest writes the content of a raw disk)
				if (disk.format !== "qcow2" && disk.format !== "raw")
					conflict("Only raw and qcow2 disks can be expanded");
				await storage.resizeVolume(
					disk.pool as PoolName,
					disk.volume,
					newBytes,
					disk.format,
				);
			}
			domains.invalidate(name);
			const after = (await domains.getDomain(name))?.disks.find(
				(d) => d.target === target,
			);
			if (!after || after.capacityBytes < newBytes)
				throw new NeoError(
					"INTERNAL",
					"libvirt did not grow the disk to the new size",
				);
		},

		async addDisk(name, sizeBytes, bus, opts) {
			if (!DiskBus.safeParse(bus).success) invalid("Unknown disk bus");
			if (bus === "nvme")
				invalid(
					"NVMe disks are not available: libvirt 11 cannot attach an emulated NVMe disk to a machine",
				);
			if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1)
				invalid("The size must be a positive whole number of bytes");
			const pool = opts?.pool ?? "neo-vms";
			if (!isVmDiskPool(pool)) invalid("Not a place for the disk of a machine");
			const ref = await domainRef(virsh, name);
			const { state } = await domains.state(name);
			const active = state !== "stopped";
			if (active && bus !== "virtio")
				conflict(
					"SATA and NVMe disks can be added while the machine is stopped",
				);
			const saved = parseDomainXml(await inactiveXml(ref));
			const live = active
				? parseDomainXml(await virsh.run(["dumpxml", "--domain", ref]))
				: saved;
			const target = nextTarget(
				bus === "virtio" ? "vd" : "sd",
				targetsOf(saved, live),
			);

			const existing = new Set([
				...(await storage.volumes(pool)).map((v) => v.name),
				// also in no other place: what is named after a disk (a layer, a backup's part) goes by the name alone
				...[...saved.disks, ...live.disks].map((d) => d.volume),
			]);
			let index = saved.disks.length;
			while (existing.has(`${name}-disk${index}.qcow2`)) index++;
			const volume = `${name}-disk${index}.qcow2`;
			if (volume.length > 200) invalid("The machine name is too long");

			// from before it exists until the machine has it, nobody else writes it (a hot-plug opens it as qcow2 right away)
			await opts?.claim?.([volume]);
			await storage.createVolume(pool, volume, sizeBytes, "qcow2");
			try {
				await virsh.run(
					[
						"attach-device",
						"--domain",
						ref,
						"--file",
						"/dev/stdin",
						"--config",
						...(active ? ["--live"] : []),
					],
					{
						input: `${diskDeviceXml({
							target,
							bus,
							pool,
							volume,
							format: "qcow2",
						})}\n`,
					},
				);
			} catch (error) {
				await storage.deleteVolume(pool, volume).catch(() => {});
				throw error;
			}
			domains.invalidate(name);
			return target;
		},

		async setCdrom(name, target, image) {
			if (target !== null && !DriveTarget.safeParse(target).success)
				invalid("Invalid drive name");
			if (image !== null && !ImageRef.safeParse(image).success)
				invalid("Invalid image");
			// QEMU opens what the name leads to, links and all
			const looked = image ? await storage.lookAtImage(image) : null;
			const ref = await domainRef(virsh, name);
			const { state } = await domains.state(name);
			const active = state !== "stopped";
			const saved = parseDomainXml(await inactiveXml(ref));
			const live = active
				? parseDomainXml(await virsh.run(["dumpxml", "--domain", ref]))
				: saved;

			const drive = target
				? saved.cdroms.find((c) => c.target === target)
				: saved.cdroms[0];
			if (target && !drive)
				throw new NeoError("NOT_FOUND", `${name} has no drive ${target}`);
			const flags = ["--config", ...(active ? ["--live"] : [])];

			if (!drive) {
				// No CD drive yet.
				if (!image) return;
				if (active) conflict("Add a CD drive while the machine is stopped");
				const arch = saved.arch;
				const newTarget = nextTarget("sd", targetsOf(saved, live));
				await virsh.run(
					[
						"attach-device",
						"--domain",
						ref,
						"--file",
						"/dev/stdin",
						"--config",
					],
					{
						input: `${cdromDeviceXml({ target: newTarget, image }, cdromBus(arch))}\n`,
					},
				);
				domains.invalidate(name);
				return;
			}

			if (!image) {
				// An empty drive has nothing to eject.
				const liveDrive = live.cdroms.find((c) => c.target === drive.target);
				if (!drive.image && !drive.path && !liveDrive?.path) return;
				await virsh.run([
					"change-media",
					"--domain",
					ref,
					"--path",
					drive.target,
					"--eject",
					...flags,
					"--force",
				]);
				domains.invalidate(name);
				return;
			}

			// The library file must exist; its path is whatever libvirt says (a NAS directory is the owner's).
			const path = (
				await virsh.run([
					"vol-path",
					"--pool",
					image.pool,
					"--vol",
					image.volume,
				])
			).trim();
			if (isNasPool(image.pool)) {
				// The NAS keeps its owner and label (relabel='no'): the whole drive is written again.
				await virsh.run(
					[
						"update-device",
						"--domain",
						ref,
						"--file",
						"/dev/stdin",
						...flags,
						"--force",
					],
					{
						input: `${cdromDeviceXml({ target: drive.target, image }, driveBus(drive.bus))}\n`,
					},
				);
				// Whoever writes to the share may have swapped the file between the look and QEMU's own opening of it.
				const still = await storage.lookAtImage(image).catch(() => null);
				if (still !== looked) {
					await virsh.run([
						"change-media",
						"--domain",
						ref,
						"--path",
						drive.target,
						"--eject",
						...flags,
						"--force",
					]);
					domains.invalidate(name);
					conflict(
						`${image.volume} was changed on the share while it was inserted, so the drive is empty now. Try again.`,
					);
				}
			} else {
				// `--update` also replaces media that is already inserted.
				await virsh.run([
					"change-media",
					"--domain",
					ref,
					"--path",
					drive.target,
					"--update",
					"--source",
					path,
					...flags,
					"--force",
				]);
			}
			domains.invalidate(name);
		},
	};
}

const driveBus = (bus: string): "sata" | "scsi" =>
	bus === "scsi" ? "scsi" : "sata";
