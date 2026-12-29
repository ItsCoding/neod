import { type HostFacts, readQcow2Head, type VmDriver, vmOn } from "@neo/host";
import {
	type BoxId,
	formatSize,
	isVmDiskPool,
	type MachineDetail,
	type MoveCheck,
	type MoveCheckResult,
	NeoError,
} from "@neo/shared";
import {
	firmwareNotMoved,
	firmwareRefused,
	MOVED_TO,
} from "./move-firmware.js";
import type { MachineService } from "./service.js";

// Moving a machine to the other box: what is looked at before anything stops (second box, phase 2, milestone 3). Every check says what
// it found and, when it refuses, what to change. Nothing here changes anything.

const GB = 2 ** 30;
/** What the target pool keeps free beyond the whole size of the disks. */
export const MOVE_DISK_HEADROOM = 10 * GB;
/** What the target keeps free of memory beyond the machine's maximum. */
export const MOVE_MEMORY_HEADROOM_MIB = 2048;

export interface MoveBoxInfo {
	name: string;
	online: boolean;
	/** The release the box runs, null when it is not known. */
	release: string | null;
}

export interface MoveDeps {
	machines: Pick<
		MachineService,
		"list" | "driver" | "capacity" | "originals" | "isReserved"
	>;
	/** The state of a box (`local` is this server); null for a box that is not there. */
	box(id: BoxId): MoveBoxInfo | null;
	/** Whether a job (other than a move that is checked) works on this machine now. */
	jobOn(machine: string): string | null;
	/** Whether a backup of this machine can be made now: null, or the reason it cannot. */
	backupBlocked?(uuid: string): Promise<string | null>;
	/** The speed measured between two boxes at an earlier move, in bytes per second; null when none is known. */
	speed(from: BoxId, to: BoxId): number | null;
}

/** The first bytes of a disk file, to see whether it leans on another file (a backing file does not move with a copy of the one file). */
async function backingOf(
	vm: VmDriver,
	pool: string,
	volume: string,
): Promise<string | null> {
	const stop = new AbortController();
	const { stream } = await vm.readVolume(pool as never, volume, {
		signal: stop.signal,
	});
	// stopped by the abort below: that ends the stream with an error nobody is waiting for
	stream.on("error", () => {});
	const parts: Buffer[] = [];
	let have = 0;
	try {
		for await (const chunk of stream) {
			parts.push(chunk as Buffer);
			have += (chunk as Buffer).length;
			if (have >= HEAD_BYTES) break;
		}
	} catch {
		// an aborted read ends here
	} finally {
		stop.abort();
		stream.destroy();
	}
	try {
		return readQcow2Head(Buffer.concat(parts).subarray(0, HEAD_BYTES)).backing;
	} catch {
		return "a header that cannot be trusted";
	}
}

const HEAD_BYTES = 1024 * 1024;

// Sizes read as in the app, whose dialog shows these sentences (decimal units).
const mib = (value: number) => formatSize(value * 2 ** 20);

const pass = (id: string, text: string, warning = false): MoveCheck => ({
	id,
	ok: true,
	text,
	fix: null,
	warning,
});
const refuse = (id: string, text: string, fix: string): MoveCheck => ({
	id,
	ok: false,
	text,
	fix,
	warning: false,
});

/** The bytes that cross the connection for a disk: a raw file is its capacity long, a qcow2 file about what it has written. */
export const diskCopyBytes = (d: {
	format: string;
	capacityBytes: number;
	allocationBytes: number;
}): number => (d.format === "raw" ? d.capacityBytes : d.allocationBytes);

/** What the processor of the target means for a machine of the source (see the plan: vendor and fixed models matter, features warn). */
function cpuCheck(
	detail: MachineDetail,
	from: HostFacts | undefined,
	to: HostFacts | undefined,
	toName: string,
): MoveCheck {
	if (!from || !to)
		return pass(
			"cpu",
			"The processors could not be compared (a box did not say what it has)",
			true,
		);
	const model = detail.cpuModel;
	const generic = new Set(["host-model", "max", "maximum", "qemu64", ""]);
	if (model === "host-passthrough") {
		if (from.cpu.vendor && to.cpu.vendor && from.cpu.vendor !== to.cpu.vendor)
			return refuse(
				"cpu",
				`The machine uses the processor of its box as it is (${from.cpu.vendor}), and ${toName} has a ${to.cpu.vendor} processor`,
				"Change the processor type of the machine to a named model in its hardware settings, restart it, and try again",
			);
		const lacking =
			from.cpu.features.length > 0 && to.cpu.features.length > 0
				? from.cpu.features.filter((f) => !to.cpu.features.includes(f))
				: [];
		if (lacking.length > 0)
			return pass(
				"cpu",
				`${toName}'s processor lacks ${lacking.length} feature${lacking.length === 1 ? "" : "s"} of the processor the machine ran on (${lacking.slice(0, 6).join(", ")}${lacking.length > 6 ? ", …" : ""}). The guest sees the new processor after the move; programs that use those features may fail`,
				true,
			);
		return pass("cpu", "Both processors are alike for this machine");
	}
	if (generic.has(model))
		return pass("cpu", "The machine has a general processor type");
	if (to.cpu.models.length === 0)
		return pass(
			"cpu",
			`${toName} did not say which processor models it supports, so ${model} could not be checked`,
			true,
		);
	if (!to.cpu.models.includes(model))
		return refuse(
			"cpu",
			`The machine has the fixed processor model ${model}, which ${toName} cannot give it`,
			"Change the processor type of the machine to host-passthrough or a model the other box supports, and try again",
		);
	return pass("cpu", `${toName} supports the processor model ${model}`);
}

/** The LAN: the same bridge name, and the same default gateway (address and hardware address) on both boxes. */
function networkCheck(
	detail: MachineDetail,
	fromBridges: string[],
	toBridges: string[],
	from: HostFacts | undefined,
	to: HostFacts | undefined,
	toName: string,
): MoveCheck {
	const nics = detail.nics;
	if (nics.some((n) => n.source.kind !== "bridge"))
		return refuse(
			"network",
			"The machine is on the NAT network, whose addresses exist only on its own box",
			"Connect it to the LAN bridge in its hardware settings, restart it, and try again",
		);
	const missing = [
		...new Set(
			nics.flatMap((n) =>
				n.source.kind === "bridge" && !toBridges.includes(n.source.bridge)
					? [n.source.bridge]
					: [],
			),
		),
	];
	if (missing.length > 0)
		return refuse(
			"network",
			`${toName} has no network bridge called ${missing.join(", ")} (it has ${toBridges.join(", ") || "none"})`,
			`Set up the bridge ${missing[0]} on ${toName}, and try again`,
		);
	void fromBridges;
	const a = from?.gateway;
	const b = to?.gateway;
	if (!a || !b)
		return pass(
			"network",
			"The machine is on the LAN bridge. Whether both boxes are on the same LAN could not be checked (a box did not tell its gateway)",
			true,
		);
	if (a.address !== b.address)
		return refuse(
			"network",
			`The two boxes are not on the same LAN: their gateways are ${a.address} and ${b.address}`,
			"Connect both boxes to the same network, and try again",
		);
	if (a.mac && b.mac && a.mac !== b.mac)
		return refuse(
			"network",
			`The two boxes use the gateway address ${a.address}, but the gateways have different hardware addresses: they are not the same LAN`,
			"Connect both boxes to the same network, and try again",
		);
	return pass(
		"network",
		a.mac && b.mac
			? "Both boxes are on the same LAN (same gateway address and hardware address)"
			: "Both boxes use the same gateway address (its hardware address could not be read on one of them)",
		!(a.mac && b.mac),
	);
}

/**
 * Everything that is looked at before a move. `to` is the box the machine goes to; the box it is on now is where the list says. The
 * answer lists the checks (a refused one stops the move), the bytes that cross the connection and the time that takes when a speed is known.
 */
export async function moveChecks(
	deps: MoveDeps,
	input: { name: string; to: BoxId; backup?: boolean },
): Promise<MoveCheckResult> {
	const { machines } = deps;
	const listed = machines.list().find((m) => m.name === input.name);
	if (!listed)
		throw new NeoError("NOT_FOUND", `The machine ${input.name} does not exist`);
	const from: BoxId = listed.box ?? "local";
	if (from === input.to)
		throw new NeoError("INVALID", `${input.name} is on that box already`);
	const toInfo = deps.box(input.to);
	if (!toInfo) throw new NeoError("NOT_FOUND", "There is no such box");
	const fromInfo = deps.box(from) ?? {
		name: "its box",
		online: false,
		release: null,
	};
	const checks: MoveCheck[] = [];

	// ---- both boxes online, one release ----
	const away = [fromInfo, toInfo].find((b) => !b.online);
	if (away || listed.offline)
		checks.push(
			refuse(
				"boxes",
				`${away?.name ?? fromInfo.name} is offline`,
				"Wait until it is online (or wake it), and try again",
			),
		);
	else if (fromInfo.release !== toInfo.release)
		checks.push(
			refuse(
				"boxes",
				`The two boxes run different releases of neod (${fromInfo.release ?? "?"} and ${toInfo.release ?? "?"})`,
				"Update the box that is behind (Settings > Boxes), and try again",
			),
		);
	else
		checks.push(
			pass(
				"boxes",
				`${fromInfo.name} and ${toInfo.name} are online and run the same release`,
			),
		);
	if (!checks[0]?.ok) {
		// nothing else can be asked of a box that is not there
		return {
			checks,
			copyBytes: 0,
			estimateSeconds: null,
			bytesPerSecond: null,
		};
	}

	const sourceVm = vmOn(machines.driver, from);
	const targetVm = vmOn(machines.driver, input.to);
	const detail = await sourceVm.get(input.name);
	if (!detail)
		throw new NeoError("NOT_FOUND", `The machine ${input.name} does not exist`);

	// ---- the machine: stopped or running cleanly, nothing else at work on it ----
	const job = deps.jobOn(input.name);
	if (job || listed.busy)
		checks.push(
			refuse(
				"state",
				job
					? `${job} is working on the machine`
					: `The machine is busy (${listed.busy?.op})`,
				"Wait until it has finished, and try again",
			),
		);
	else if (detail.state === "stopped")
		checks.push(pass("state", "The machine is off"));
	else if (detail.state === "running")
		checks.push(
			pass(
				"state",
				"The machine is running. It is shut down cleanly first (neod never forces it off); if it does not stop within 3 minutes the move ends and it keeps running",
			),
		);
	else
		checks.push(
			refuse(
				"state",
				`The machine is ${detail.state}`,
				"Resume it or shut it down yourself, and try again",
			),
		);

	// ---- snapshots, saved state, safety overlay ----
	const support = await sourceVm.safetySupport(input.name).catch(() => null);
	const saved =
		support && !support.ok && /saved state/i.test(support.reason ?? "");
	if (detail.snapshotCount > 0)
		checks.push(
			refuse(
				"snapshots",
				`The machine has ${detail.snapshotCount} snapshot${detail.snapshotCount === 1 ? "" : "s"}, which belong to its disks on this box`,
				"Delete the snapshots in the machine's Snapshots tab, and try again",
			),
		);
	else if (saved)
		checks.push(
			refuse(
				"snapshots",
				"The machine has a saved state (it was saved while it ran)",
				"Start it and shut it down normally once, and try again",
			),
		);
	else if (support && !support.ok && support.leftover)
		checks.push(
			refuse(
				"snapshots",
				"The machine still runs on the safety copy of an update that did not finish",
				"Finish or undo that update in Maintenance, and try again",
			),
		);
	else
		checks.push(
			pass("snapshots", "No snapshots, no saved state, no safety copy"),
		);

	// ---- disks and devices ----
	const strange = detail.disks.filter(
		(d) => !isVmDiskPool(d.pool) || !d.volume,
	);
	// all of them go into one pool there
	const names = detail.disks.map((d) => d.volume);
	const twins = names.filter((name, i) => names.indexOf(name) !== i);
	const xml = await sourceVm.dumpXml(input.name);
	const passthrough =
		/<hostdev\b|<redirdev\b|<filesystem\b|qemu:commandline|<disk\b[^>]*type=['"]block['"]/.test(
			xml,
		);
	// the layer of a backup is neod's own file: neod merges it, and a merge by hand is what the owner should not do
	const layered = detail.disks.some((d) => d.volume?.includes(".neo-bk-"));
	const backed: string[] = [];
	if (strange.length === 0 && !passthrough && !layered)
		for (const d of detail.disks)
			if (d.pool && d.volume && (await backingOf(sourceVm, d.pool, d.volume)))
				backed.push(d.target);
	if (strange.length > 0)
		checks.push(
			refuse(
				"disks",
				`${strange.length === 1 ? "A disk is" : "Some disks are"} not in the machine storage of this box (${strange.map((d) => d.target).join(", ")})`,
				"Move the disk into the machine pool, or remove it from the machine, and try again",
			),
		);
	else if (twins.length > 0)
		checks.push(
			refuse(
				"disks",
				`Two disks of the machine have files of one name (${twins[0]}), which cannot lie side by side on the other box`,
				'Move one of them to the place of the other with "Move disk", which gives it a name of its own, and try again',
			),
		);
	else if (passthrough)
		checks.push(
			refuse(
				"disks",
				"The machine has a device of the box passed through (a PCI or USB device, a shared folder or a raw disk)",
				"Remove that device from the machine, and try again",
			),
		);
	else if (layered)
		checks.push(
			refuse(
				"disks",
				"A backup's working layer is still in place; neod merges it",
				"Try again in a few minutes",
			),
		);
	else if (backed.length > 0)
		checks.push(
			refuse(
				"disks",
				`${backed.length === 1 ? "A disk leans" : "Some disks lean"} on a base image (${backed.join(", ")}): a copy of the one file would not start`,
				"Make the disk whole with a snapshot merge or a new disk copy, and try again",
			),
		);
	else
		checks.push(
			pass(
				"disks",
				`${detail.disks.length} disk${detail.disks.length === 1 ? "" : "s"} in the machine storage, no devices passed through${detail.cdroms.some((c) => c.image) ? ". Installer images in the CD drive are ejected" : ""}`,
			),
		);

	// ---- what the target is like ----
	const [fromCaps, toCaps] = await Promise.all([
		sourceVm.capabilities(),
		targetVm.capabilities(),
	]);
	checks.push(
		networkCheck(
			detail,
			fromCaps.bridges,
			toCaps.bridges,
			fromCaps.host,
			toCaps.host,
			toInfo.name,
		),
	);
	checks.push(cpuCheck(detail, fromCaps.host, toCaps.host, toInfo.name));
	const notMoved =
		firmwareNotMoved(xml, detail.name) ??
		firmwareRefused(xml, toCaps.bridges, toInfo.name);
	if (detail.arch !== "other" && detail.arch !== toCaps.arch)
		checks.push(
			refuse(
				"firmware",
				`The machine is a ${detail.arch} machine, and ${toInfo.name} is a ${toCaps.arch} box`,
				"A machine cannot change its processor architecture",
			),
		);
	else if (detail.firmware !== "bios" && toCaps.host && !toCaps.host.uefi)
		checks.push(
			refuse(
				"firmware",
				`The machine boots with UEFI, and ${toInfo.name} has no UEFI firmware installed`,
				`Install the UEFI firmware (package ovmf) on ${toInfo.name}, and try again`,
			),
		);
	else if (detail.tpm && toCaps.host && !toCaps.host.tpm)
		checks.push(
			refuse(
				"firmware",
				`The machine has a TPM, and ${toInfo.name} cannot give a machine one`,
				`Install swtpm on ${toInfo.name}, and try again`,
			),
		);
	else if (notMoved)
		checks.push(refuse("firmware", notMoved.text, notMoved.fix));
	else
		checks.push(
			pass(
				"firmware",
				`${toInfo.name} can run the machine's firmware${detail.firmware === "bios" ? "" : detail.tpm ? " (UEFI variables and TPM state move with it)" : " (UEFI variables move with it)"}`,
			),
		);

	const cap = await machines.capacity(input.to);
	const need = detail.disks.reduce((sum, d) => sum + d.capacityBytes, 0);
	const room = cap.pool.availableBytes;
	checks.push(
		room >= need + MOVE_DISK_HEADROOM
			? pass(
					"space",
					`${toInfo.name} has ${formatSize(room)} free in the machine storage; the disks are ${formatSize(need)} in size`,
				)
			: refuse(
					"space",
					`${toInfo.name} has ${formatSize(room)} free in the machine storage; the disks are ${formatSize(need)} in size and ${formatSize(MOVE_DISK_HEADROOM)} are kept free besides`,
					`Free ${formatSize(need + MOVE_DISK_HEADROOM - room)} on ${toInfo.name}, and try again`,
				),
	);
	const freeMiB = cap.memoryMiB - cap.assignedMemoryMiB;
	const needMiB = detail.maxMemoryMiB + MOVE_MEMORY_HEADROOM_MIB;
	checks.push(
		freeMiB >= needMiB
			? pass(
					"memory",
					`${toInfo.name} has ${mib(freeMiB)} of memory not promised to a machine; this one may use up to ${mib(detail.maxMemoryMiB)}`,
				)
			: refuse(
					"memory",
					`${toInfo.name} has ${mib(Math.max(0, freeMiB))} of memory not promised to a machine; this one may use up to ${mib(detail.maxMemoryMiB)} and ${mib(MOVE_MEMORY_HEADROOM_MIB)} are kept free besides`,
					"Lower the maximum memory of the machine, or stop a machine on the other box, and try again",
				),
	);

	// ---- the names on the target ----
	const taken: string[] = [];
	// An error is never read as "free": a box that cannot say what it has is a refusal, not an empty box.
	let unreadable: string | null = null;
	const unread = (error: unknown) => {
		unreadable ??= error instanceof Error ? error.message : "it did not answer";
		return null;
	};
	if ((await targetVm.get(input.name).catch(unread)) !== null)
		taken.push(`a machine named ${input.name}`);
	if (machines.list().some((m) => m.box === input.to && m.id === detail.id))
		taken.push("a machine with the same UUID");
	if (
		machines.originals.byName(input.name) ||
		machines.originals.get(detail.id)
	)
		taken.push("a kept original of an earlier move");
	if (machines.isReserved(input.name)) taken.push("a name that is in use");
	// the pool is read again, not taken from a list that may be old
	const targetVolumes = new Set(
		(
			(await targetVm.volumes(MOVED_TO, { refresh: true }).catch(unread)) ?? []
		).map((v) => v.name),
	);
	const clash = detail.disks.filter(
		(d) => d.volume && targetVolumes.has(d.volume),
	);
	if (clash.length > 0) taken.push(`a disk file named ${clash[0]?.volume}`);
	checks.push(
		unreadable !== null
			? refuse(
					"names",
					`${toInfo.name} could not say which machines and disk files it has (${String(unreadable).slice(0, 200)})`,
					"Try again when the box answers",
				)
			: taken.length === 0
				? pass(
						"names",
						"The name, the UUID and the disk files are free on the other box",
					)
				: refuse(
						"names",
						`${toInfo.name} has ${taken.join(" and ")}`,
						taken.some((t) => t.includes("original"))
							? "Go back to the box it came from, or delete the original of the earlier move, and try again"
							: "Remove or rename that on the other box, and try again",
					),
	);

	// ---- the backup ----
	if (input.backup) {
		const why = (await deps.backupBlocked?.(detail.id)) ?? null;
		checks.push(
			why
				? refuse(
						"backup",
						`The backup cannot be made: ${why}`,
						"Fix the backup destination (Settings > Backups), or move without a backup",
					)
				: pass("backup", "The backup before the move can be made"),
		);
	}

	const copyBytes = detail.disks.reduce((sum, d) => sum + diskCopyBytes(d), 0);
	const speed = deps.speed(from, input.to);
	// The disks cross the connection once to be written and once more to be read back and compared when the target is another box.
	const passes = input.to === "local" ? 1 : 2;
	return {
		checks,
		copyBytes,
		bytesPerSecond: speed,
		estimateSeconds:
			speed && speed > 0 ? Math.ceil((copyBytes * passes) / speed) : null,
	};
}
