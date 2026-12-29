import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DATA_SLOTS,
	type DataSlot,
	type Drive,
	dataDiskMapper,
	dataDiskOpenUnit,
	NeoError,
} from "@neo/shared";
import { parseMountinfo } from "../mountinfo.js";
import { PB_MAPPER, PB_MAPPER_DEVICE } from "../preboot/paths.js";
import { openArgs } from "./data-disk-units.js";
import {
	DISK_KEY_HANDOFF,
	DiskKeyAnswer,
	type DiskKeyRefusal,
	type DiskKeyRequest,
	diskKeyPath,
	KEY_FILE_PBKDF,
} from "./disk-key-child.js";
import type { DriveKit } from "./drive-kit.js";
import { DRIVES_FIXED, type DrivesDeps } from "./drives.js";
import type { UnitStore } from "./units.js";

// The encrypted volume of a data disk (LUKS2 on its one partition): made, opened and closed. Whether a volume is open, which one
// and on what it lies is asked of the kernel (`/sys/class/block/dm-*`), never of a name alone. The keys are read and written by
// disk-key-child.ts; this process never holds one.

const MINUTE = 60_000;
const HOST_MOUNTS = "/proc/1/mountinfo";

const KEY_CHILD = fileURLToPath(
	new URL(
		`./disk-key-child${extname(fileURLToPath(import.meta.url))}`,
		import.meta.url,
	),
);

/** What is open under the fixed name of a slot. */
export interface OpenVolume {
	/** `dm-3` */
	kname: string;
	/** `/dev/dm-3` */
	path: string;
	/** `major:minor` */
	device: string;
	/** The id of the encrypted volume; null when it is something else that has the name. */
	volume: string | null;
	/** The kernel names of the partitions it lies on that are still there. */
	on: string[];
	/** The disk under it is gone: it is open and leads nowhere. */
	gone: boolean;
}

export interface VolumeDeps {
	drives: Pick<DrivesDeps, "readText" | "listDir">;
	bins: { cryptsetup: string; node: string; flock: string };
	units: Pick<UnitStore, "readOwnedUnit" | "stop">;
}

const KEYS_FAILED = "neod could not prepare the encryption of this disk";
const STILL_USED =
	"Something is still using this disk. Close it there and try again.";
const KEY_REFUSALS: Record<
	DiskKeyRefusal,
	["CONFLICT" | "INVALID" | "UNAVAILABLE", string]
> = {
	"no-key": [
		"CONFLICT",
		"This system has no key for this disk. On the server, run: sudo neo disks use-again",
	],
	"not-a-key": [
		"INVALID",
		"That is not a recovery key. Check it for typing mistakes.",
	],
	"wrong-key": ["INVALID", "That recovery key does not open this disk"],
	half: [
		"UNAVAILABLE",
		"This system's key is in the disk, but not yet where the start of the server uses it. Run the same command again.",
	],
	"no-header": ["UNAVAILABLE", "There is no copy of the disk's header here"],
	"not-copied": [
		"UNAVAILABLE",
		"The copy of the disk's header could not be put on the share",
	],
	failed: ["UNAVAILABLE", KEYS_FAILED],
};

/**
 * What only reads the key folder. Everything else holds the lock of the folder (`flock`): the child is in a unit of its own and goes
 * on when the helper is killed, and a second one that changed keyslots or key files beside it could take away what the first put there.
 */
const ONLY_READS = new Set<DiskKeyRequest["action"]>([
	"volume",
	"known",
	"has-header",
	"copy-header",
	"clear",
]);
/** The folder itself, which is always there: a lock on it needs no file and nothing to write. */
const KEY_LOCK = "/etc/neo";
const LOCK_WAIT_S = 30;
/** `flock` answers with this when it waited in vain, the child never does. */
const LOCKED = 75;

/** `CRYPT-LUKS2-<32 hex characters>-<name>`, as cryptsetup names its volumes to the kernel. */
function volumeId(dmUuid: string): string | null {
	const hex = /^CRYPT-LUKS2-([0-9a-f]{32})-/.exec(dmUuid)?.[1];
	return hex === undefined
		? null
		: hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

export function createVolumes(deps: VolumeDeps, kit: DriveKit) {
	const cannotLook = () =>
		new NeoError("UNAVAILABLE", "neod could not look at the encrypted disks");
	const text = async (path: string): Promise<string | null> =>
		(await deps.drives.readText(path, 1024))?.trim() ?? null;

	/**
	 * Whether this system runs from its own encrypted root: the device the kernel has mounted at `/` is neod's volume. No
	 * setting is asked. What cannot be told is an error: a disk must not end up without encryption for that.
	 */
	async function rootEncrypted(): Promise<boolean> {
		const table = await deps.drives.readText(HOST_MOUNTS, 4 * 1024 * 1024);
		const root = parseMountinfo(table ?? "").findLast(
			(m) => m.mountPoint === "/",
		);
		const unknown = () =>
			new NeoError(
				"UNAVAILABLE",
				"neod cannot tell whether this system is encrypted, so it does not erase a disk",
			);
		if (!root) throw unknown();
		const dm = `/sys/dev/block/${root.dev}/dm`;
		if ((await text(`${dm}/name`)) !== PB_MAPPER) {
			if (root.source === PB_MAPPER_DEVICE) throw unknown();
			return false;
		}
		if (!(await text(`${dm}/uuid`))?.startsWith("CRYPT-LUKS")) throw unknown();
		return true;
	}

	/** Every volume that is open under a name of a data disk. */
	async function all(): Promise<Map<DataSlot, OpenVolume>> {
		const names = await deps.drives.listDir(DRIVES_FIXED.sysClassBlock);
		if (names === null) throw cannotLook();
		const out = new Map<DataSlot, OpenVolume>();
		for (const kname of names) {
			if (!/^dm-\d{1,7}$/.test(kname)) continue;
			const dir = `${DRIVES_FIXED.sysClassBlock}/${kname}`;
			const name = await text(`${dir}/dm/name`);
			const slot = DATA_SLOTS.find((s) => dataDiskMapper(s) === name);
			if (slot === undefined) continue;
			const device = await text(`${dir}/dev`);
			const under = await deps.drives.listDir(`${dir}/slaves`);
			if (device === null || !/^\d{1,5}:\d{1,7}$/.test(device) || !under)
				throw cannotLook();
			// The link of a disk that was pulled out may still be listed; it leads nowhere then.
			const on: string[] = [];
			for (const part of under)
				if ((await text(`${dir}/slaves/${part}/dev`)) !== null) on.push(part);
			out.set(slot, {
				kname,
				path: `/dev/${kname}`,
				device,
				volume: volumeId((await text(`${dir}/dm/uuid`)) ?? ""),
				on,
				gone: on.length === 0,
			});
		}
		return out;
	}

	const foreign = (slot: DataSlot) =>
		new NeoError(
			"CONFLICT",
			`Something else is open under the name ${dataDiskMapper(slot)}. Close it first.`,
		);

	/** The open volume of a slot, null when it is closed. Another one that has its name is refused, and so never closed. */
	async function at(
		slot: DataSlot,
		volume: string,
		partition?: string,
	): Promise<OpenVolume | null> {
		const found = (await all()).get(slot) ?? null;
		if (found === null) return null;
		if (found.volume !== volume) throw foreign(slot);
		if (
			partition !== undefined &&
			(found.on.length !== 1 || `/dev/${found.on[0]}` !== partition)
		)
			throw foreign(slot);
		return found;
	}

	const cryptsetup = async (
		scope: string,
		args: string[],
		timeoutMs = 2 * MINUTE,
	): Promise<boolean> =>
		(
			await kit.unit(scope, {
				kind: "write",
				file: deps.bins.cryptsetup,
				args,
				timeoutMs,
				label: "cryptsetup",
			})
		).code === 0;

	/**
	 * Runs the child that has the keys. Its two kinds of work need different things of the host. Answers which volume the keys are
	 * for, whether they were moved to the place for it, and whether there is a copy of the header.
	 */
	async function keys(
		scope: string,
		request: DiskKeyRequest,
	): Promise<{
		volume: string | null;
		moved: boolean;
		header: boolean;
		older: boolean;
	}> {
		const onDisk = "device" in request;
		// The share is written as neod's user, which root has to become for it.
		const onShare = request.action === "copy-header";
		const child = [KEY_CHILD, JSON.stringify(request)];
		const alone = !ONLY_READS.has(request.action);
		const out = await kit.unit(scope, {
			kind: "write",
			file: alone ? deps.bins.flock : deps.bins.node,
			args: alone
				? [
						"--wait",
						String(LOCK_WAIT_S),
						"--conflict-exit-code",
						String(LOCKED),
						KEY_LOCK,
						deps.bins.node,
						...child,
					]
				: child,
			capture: true,
			properties: [
				"UMask=0077",
				...(onDisk || onShare
					? []
					: [
							"ProtectSystem=strict",
							"ReadWritePaths=/etc/neo",
							`ReadWritePaths=-${DISK_KEY_HANDOFF}`,
							"DevicePolicy=closed",
							"CapabilityBoundingSet=",
						]),
			],
			// Longer than what it waits for itself, so that it is not cut off between two of its steps.
			timeoutMs: onDisk ? 15 * MINUTE : onShare ? 3 * MINUTE : 2 * MINUTE,
			maxOutputBytes: 4096,
			label: "disk keys",
		});
		if (alone && out.code === LOCKED)
			throw new NeoError(
				"CONFLICT",
				"neod is still working on the encryption of a data disk. Wait a minute and try again.",
			);
		let answer: DiskKeyAnswer | null = null;
		try {
			if (out.code === 0) answer = DiskKeyAnswer.parse(JSON.parse(out.stdout));
		} catch {
			// no answer: refused below
		}
		if (answer === null) throw new NeoError("UNAVAILABLE", KEYS_FAILED);
		if (!answer.ok) throw new NeoError(...KEY_REFUSALS[answer.refusal]);
		return {
			volume: answer.volume ?? null,
			moved: answer.moved === true,
			header: answer.header === true,
			older: answer.older === true,
		};
	}

	/**
	 * Makes the partition an encrypted volume with that id: the key of the system in keyslot 0, the recovery key in 1.
	 * Null when either did not work, else whether a copy of its header is kept.
	 */
	async function format(
		scope: string,
		slot: DataSlot,
		volume: string,
		partition: string,
	): Promise<{ header: boolean } | null> {
		const made = await cryptsetup(
			scope,
			[
				"luksFormat",
				"--batch-mode",
				"--type",
				"luks2",
				"--uuid",
				volume,
				"--key-slot",
				"0",
				"--key-file",
				diskKeyPath(slot),
				...KEY_FILE_PBKDF,
				"--",
				partition,
			],
			5 * MINUTE,
		);
		if (!made) return null;
		return keys(scope, {
			action: "recovery",
			slot,
			volume,
			device: partition,
		}).then(
			({ header }) => ({ header }),
			() => null,
		);
	}

	/** Opens the volume on a partition; null when this system's key does not open it. */
	async function open(
		scope: string,
		slot: DataSlot,
		volume: string,
		partition: string,
	): Promise<OpenVolume | null> {
		if ((await at(slot, volume, partition)) === null)
			if (!(await cryptsetup(scope, openArgs(slot, partition)))) return null;
		return at(slot, volume, partition);
	}

	/** Closes the volume of a slot, through its unit where there is one: systemd would take it for open otherwise. */
	async function close(slot: DataSlot, volume: string): Promise<void> {
		await at(slot, volume);
		const unit = dataDiskOpenUnit(slot);
		if ((await deps.units.readOwnedUnit(unit)) !== null)
			await deps.units.stop([unit]).catch(() => {
				throw new NeoError("CONFLICT", STILL_USED);
			});
		if ((await at(slot, volume)) === null) return;
		if (!(await cryptsetup(slot, ["close", "--", dataDiskMapper(slot)])))
			throw new NeoError("CONFLICT", STILL_USED);
	}

	/**
	 * Closes what a set up that was cut off left open, on this drive or (null) on any: a volume under a name of neod whose place
	 * has no unit. cryptsetup refuses one that is in use. True when something was closed.
	 */
	async function closeLeft(
		drive: Drive | null,
		hasUnit: (slot: DataSlot) => Promise<boolean>,
	): Promise<boolean> {
		const parts = drive && new Set(drive.partitions.map((p) => p.path));
		let closed = false;
		for (const [slot, open] of await all()) {
			const here =
				parts === null ||
				(open.on.length === 1 && parts.has(`/dev/${open.on[0]}`));
			if (!here || open.volume === null || (await hasUnit(slot))) continue;
			// for no drive in particular one that is in use does not keep the others open
			const done = close(slot, open.volume).then(() => true);
			closed = (await (drive ? done : done.catch(() => false))) || closed;
		}
		return closed;
	}

	/** Refused when anything is open under the name of the slot. */
	async function requireNameFree(slot: DataSlot): Promise<void> {
		if ((await all()).has(slot)) throw foreign(slot);
	}

	return {
		rootEncrypted,
		all,
		at,
		keys,
		format,
		open,
		close,
		closeLeft,
		requireNameFree,
	};
}
