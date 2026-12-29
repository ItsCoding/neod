import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	link,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DATA_SLOTS,
	DataFsUuid,
	DataSlot,
	dataDiskMapper,
	MountName,
} from "@neo/shared";
import { z } from "zod";
import {
	dataHeader,
	type HeaderStore,
	removeOtherHeaderBackups,
	storeHeader,
} from "../statelock/header-backup.js";
import {
	formatRecoveryKey,
	newRecoveryKey,
	parseRecoveryKey,
	recoveryPassphrase,
} from "../statelock/recovery.js";

// The only code that reads or writes a key of an encrypted data disk. The helper starts it in a transient unit with the one
// request as its argument (slot, volume id and device name, nothing secret) and learns from the answer what it did, never a
// key. A key goes to cryptsetup as the path of its file or on its standard input: never as an argument, in the environment or in
// anything this prints.
//
// What it keeps, all root's, in folders only root can open:
//   <slot>.key       64 random bytes, keyslot 0: what opens the disk at every start
//   <slot>.volume    the id of the encrypted volume that key is for, written last: without it the rest is not finished
//   <slot>.header    a copy of the volume's LUKS header, for a disk whose own is damaged; made again when a keyslot changed
//   <slot>.aside     which files of old/ made room for these: they come back when this set up is taken back
//   recovery/<slot>  the recovery key, keyslot 1, as the owner writes it down; <slot>.unseen beside it until it was shown
//   old/             the files of earlier disks, as <slot>-<ms>.<kind>. neod never removes them: without its key only the
//                    recovery key opens a disk. A disk that comes back is found here by the id of its volume

export const DISK_KEYS_DIR = "/etc/neo/disk-keys";
/** Where `sudo neo disks use-again` leaves the recovery key it was given, for one call: memory only, root only. */
export const DISK_KEY_HANDOFF = "/run/neo-disk-unlock";
const KEY_BYTES = 64;
const MAX_TEXT_BYTES = 256;
const CRYPTSETUP = "/usr/sbin/cryptsetup";
/** What cryptsetup says for a key that opens nothing, and (among other things) for a keyslot that is empty. */
const WRONG_KEY = 2;
const NO_KEYSLOT = 1;

/** For the recovery key, which is typed: the parameters of the system's own volume (install/tools/state-lock/common.sh). */
const RECOVERY_PBKDF = [
	"--pbkdf",
	"argon2id",
	"--pbkdf-memory",
	"524288",
	"--iter-time",
	"2000",
] as const;
/**
 * For the key file: the least cryptsetup takes. 64 random bytes cannot be guessed however fast a guess is, and the disks are opened
 * side by side at a start, where argon2id would want 512 MiB of memory for each.
 */
export const KEY_FILE_PBKDF = [
	"--pbkdf",
	"pbkdf2",
	"--pbkdf-force-iterations",
	"1000",
] as const;

export const diskKeyPath = (slot: DataSlot, dir = DISK_KEYS_DIR): string =>
	join(dir, `${slot}.key`);
export const diskRecoveryPath = (slot: DataSlot, dir = DISK_KEYS_DIR): string =>
	join(dir, "recovery", slot);
/** There while the owner has not been shown the recovery key. */
export const diskRecoveryUnseenPath = (
	slot: DataSlot,
	dir = DISK_KEYS_DIR,
): string => join(dir, "recovery", `${slot}.unseen`);

/** The files of the keys of one disk. */
export interface KeySet {
	/** The id of its volume. In place last and gone first, so a set that has it is whole. */
	volume: string;
	key: string;
	recovery: string;
	unseen: string;
	/** A copy of the header of the volume; not there when it could not be made. */
	header: string;
}
const PARTS = ["key", "recovery", "unseen", "header"] as const;

const placeSet = (slot: DataSlot, dir: string): KeySet => ({
	volume: join(dir, `${slot}.volume`),
	key: diskKeyPath(slot, dir),
	recovery: diskRecoveryPath(slot, dir),
	unseen: diskRecoveryUnseenPath(slot, dir),
	header: join(dir, `${slot}.header`),
});
const OLD_SET = /^(disk[1-8])-(\d{1,16})$/;
const oldSet = (name: string, dir: string): KeySet => {
	const path = (kind: string) => join(dir, "old", `${name}.${kind}`);
	return {
		volume: path("volume"),
		key: path("key"),
		recovery: path("recovery"),
		unseen: path("unseen"),
		header: path("header"),
	};
};
const asidePath = (slot: DataSlot, dir: string): string =>
	join(dir, `${slot}.aside`);

const Device = z.string().regex(/^\/dev\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const which = { slot: DataSlot, volume: DataFsUuid };

export const DiskKeyRequest = z.discriminatedUnion("action", [
	/** Makes both keys for a volume that is about to be made. */
	z.strictObject({ action: z.literal("make"), ...which }),
	/** Takes them away again, when they are for that volume. */
	z.strictObject({ action: z.literal("drop"), ...which }),
	/** Which volume the keys of a slot are for. */
	z.strictObject({ action: z.literal("volume"), slot: DataSlot }),
	/** Whether this system has the keys of a volume at all, at a slot or put aside. */
	z.strictObject({ action: z.literal("known"), volume: DataFsUuid }),
	/** Puts the key that opens a volume at a slot, from wherever this system has it. */
	z.strictObject({ action: z.literal("fetch"), ...which, device: Device }),
	/** Puts the recovery key into keyslot 1 of the volume that was just made. */
	z.strictObject({ action: z.literal("recovery"), ...which, device: Device }),
	/** Opens a volume of an earlier system read only, with the recovery key that was left for it. Changes nothing on the disk. */
	z.strictObject({ action: z.literal("try"), ...which, device: Device }),
	/** Gives it a key of this system. Only after what is in it was looked at. */
	z.strictObject({ action: z.literal("adopt"), ...which, device: Device }),
	/** Does what a cut `adopt` left to do, and makes the copy of the header when there is none. Only for a key that is in place. */
	z.strictObject({ action: z.literal("finish"), ...which, device: Device }),
	/** Whether there is a copy of the header at a slot. */
	z.strictObject({ action: z.literal("has-header"), ...which }),
	/** Puts the copy of the header on a share, encrypted with the disk's own recovery key; the older copies go. */
	z.strictObject({
		action: z.literal("copy-header"),
		slot: DataSlot,
		volume: DataFsUuid,
		share: MountName,
		uid: z.number().int().positive(),
		gid: z.number().int().positive(),
	}),
	/** Takes away the recovery key that was left for a slot; for none, every one its command did not take away itself. */
	z.strictObject({ action: z.literal("clear"), slot: DataSlot.nullable() }),
]);
export type DiskKeyRequest = z.infer<typeof DiskKeyRequest>;

export const DiskKeyRefusal = z.enum([
	/** No recovery key was left for it. */
	"no-key",
	"not-a-key",
	"wrong-key",
	/** The key of this system is in the disk, but not yet where a start looks for it. */
	"half",
	/** There is no copy of the header here. */
	"no-header",
	/** The share did not take it. */
	"not-copied",
	"failed",
]);
export type DiskKeyRefusal = z.infer<typeof DiskKeyRefusal>;
export const DiskKeyAnswer = z.union([
	z.strictObject({
		ok: z.literal(true),
		volume: DataFsUuid.nullable().optional(),
		/** The keys were somewhere else and are at the slot now; `drop` puts back what was there. */
		moved: z.boolean().optional(),
		/** There is a copy of the header at the slot. */
		header: z.boolean().optional(),
		/** An older copy on the share could not be removed. */
		older: z.boolean().optional(),
	}),
	z.strictObject({ ok: z.literal(false), refusal: DiskKeyRefusal }),
]);
export type DiskKeyAnswer = z.infer<typeof DiskKeyAnswer>;

export interface DiskKeyDeps {
	dir: string;
	handoff: string;
	rootUid: number;
	now: () => number;
	/** Where the copies of the headers go on a share, written as that user. */
	store: (
		share: string,
		owner: { uid: number; gid: number },
	) => Promise<HeaderStore>;
	/** Runs cryptsetup and answers its exit code. Its standard input is the only way a secret goes in. */
	cryptsetup: (args: string[], stdin?: string) => Promise<number>;
}

const isThere = (path: string): Promise<boolean> =>
	lstat(path).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);

/** The folder, made when it is missing; one that is not root's alone is refused. */
async function ownFolder(path: string, rootUid: number): Promise<void> {
	const made = await mkdir(path, { mode: 0o700 }).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
			return false;
		},
	);
	if (made) await syncFolder(dirname(path));
	const info = await lstat(path);
	if (!info.isDirectory() || info.uid !== rootUid || (info.mode & 0o077) !== 0)
		throw new Error("the folder of the keys is not root's alone");
}

/** What was written or renamed in a folder is on the disk. */
async function syncFolder(path: string): Promise<void> {
	const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function writeNew(path: string, content: Buffer | string): Promise<void> {
	const handle = await open(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		0o600,
	);
	try {
		await handle.writeFile(content);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/** A small text only root can read or write; null when there is none, or when it is anything else. */
async function readText(path: string, rootUid: number): Promise<string | null> {
	let handle: FileHandle;
	try {
		handle = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch {
		return null;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.uid !== rootUid || (info.mode & 0o077) !== 0)
			return null;
		const buffer = Buffer.alloc(MAX_TEXT_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return bytesRead > MAX_TEXT_BYTES
			? null
			: buffer.subarray(0, bytesRead).toString("utf8").trim();
	} finally {
		await handle.close();
	}
}

const removeFile = (path: string): Promise<void> =>
	unlink(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});

/** The volume a set is for; null when there is none, or when it was not finished. */
async function volumeOfSet(
	set: KeySet,
	rootUid: number,
): Promise<string | null> {
	const found = DataFsUuid.safeParse(await readText(set.volume, rootUid));
	return found.success && (await isThere(set.key)) ? found.data : null;
}
const volumeOf = (slot: DataSlot, deps: DiskKeyDeps): Promise<string | null> =>
	volumeOfSet(placeSet(slot, deps.dir), deps.rootUid);

async function syncSet(set: KeySet): Promise<void> {
	await syncFolder(dirname(set.recovery));
	if (dirname(set.volume) !== dirname(set.recovery))
		await syncFolder(dirname(set.volume));
}

/** The same files under other names. Whatever cuts it off, the set it came from is still whole. */
async function linkSet(from: KeySet, to: KeySet): Promise<void> {
	for (const part of [...PARTS, "volume"] as const)
		if (await isThere(from[part])) await link(from[part], to[part]);
	await syncSet(to);
}

async function removeSet(set: KeySet): Promise<void> {
	await removeFile(set.volume);
	for (const part of PARTS) await removeFile(set[part]);
	await syncSet(set);
}

/** Every finished set this system has: the places first, then the old ones, the newest first. */
export async function keySets(
	dir: string,
	rootUid: number,
): Promise<
	{ slot: DataSlot; volume: string; since: number | null; set: KeySet }[]
> {
	const old = (await readdir(join(dir, "old")).catch(() => [] as string[]))
		.map((name) => OLD_SET.exec(name.replace(/\.volume$/, "")))
		.filter((m) => m !== null)
		.map((m) => ({
			slot: DataSlot.parse(m[1]),
			since: Number(m[2]),
			set: oldSet(m[0], dir),
		}))
		.sort((a, b) => b.since - a.since);
	const all = [
		...DATA_SLOTS.map((slot) => ({
			slot,
			since: null,
			set: placeSet(slot, dir),
		})),
		...old,
	];
	const out = [];
	for (const one of all) {
		const volume = await volumeOfSet(one.set, rootUid);
		if (volume !== null) out.push({ ...one, volume });
	}
	return out;
}

/** The files at this place go aside, never away. Answers the name they have there; null when there were none. */
async function setAside(
	slot: DataSlot,
	deps: DiskKeyDeps,
): Promise<string | null> {
	const here = placeSet(slot, deps.dir);
	await removeFile(asidePath(slot, deps.dir));
	const there = [];
	for (const part of [...PARTS, "volume"] as const)
		there.push(await isThere(here[part]));
	if (!there.includes(true)) return null;
	const old = join(deps.dir, "old");
	await ownFolder(old, deps.rootUid);
	const taken = await readdir(old);
	let at = deps.now();
	while (taken.some((name) => name.startsWith(`${slot}-${at}.`))) at += 1;
	const name = `${slot}-${at}`;
	await linkSet(here, oldSet(name, deps.dir));
	await removeSet(here);
	return name;
}

/** Fills a place: what was there goes aside, and comes back when `fill` fails. */
async function replace(
	slot: DataSlot,
	deps: DiskKeyDeps,
	fill: (here: KeySet) => Promise<void>,
): Promise<void> {
	await ownFolder(deps.dir, deps.rootUid);
	await ownFolder(join(deps.dir, "recovery"), deps.rootUid);
	const aside = await setAside(slot, deps);
	try {
		if (aside !== null) await writeNew(asidePath(slot, deps.dir), aside);
		const here = placeSet(slot, deps.dir);
		await fill(here);
		await syncSet(here);
	} catch (error) {
		await putBack(slot, aside, deps).catch(() => {});
		throw error;
	}
}

/** Takes the keys of a place away and puts back the ones that made room for them. */
async function putBack(
	slot: DataSlot,
	aside: string | null,
	deps: DiskKeyDeps,
): Promise<void> {
	const here = placeSet(slot, deps.dir);
	await removeSet(here);
	if (aside !== null) {
		const old = oldSet(aside, deps.dir);
		await linkSet(old, here);
		await removeSet(old);
	}
	await removeFile(asidePath(slot, deps.dir));
	await syncFolder(deps.dir);
}

/** The same for keys that were put there earlier. */
async function takeBack(slot: DataSlot, deps: DiskKeyDeps): Promise<void> {
	const name = await readText(asidePath(slot, deps.dir), deps.rootUid);
	await putBack(
		slot,
		name !== null && OLD_SET.exec(name)?.[1] === slot ? name : null,
		deps,
	);
}

/** Writes the keys of a volume; `recovery` is the one the owner typed, null makes a new one. */
const make = (
	slot: DataSlot,
	volume: string,
	recovery: Buffer | null,
	deps: DiskKeyDeps,
): Promise<void> =>
	replace(slot, deps, async (here) => {
		await writeNew(here.key, randomBytes(KEY_BYTES));
		await writeNew(
			here.recovery,
			`${formatRecoveryKey(recovery ?? newRecoveryKey())}\n`,
		);
		if (recovery === null) await writeNew(here.unseen, "");
		await writeNew(here.volume, `${volume}\n`);
	});

const failed: DiskKeyAnswer = { ok: false, refusal: "failed" };
const opens = (slot: number): string[] => [
	"open",
	"--test-passphrase",
	"--type",
	"luks2",
	"--key-slot",
	String(slot),
];

/** The start of a LUKS2 header, and where the id of its volume is. */
const LUKS2_MAGIC = Buffer.from([0x4c, 0x55, 0x4b, 0x53, 0xba, 0xbe, 0, 2]);
const LUKS2_ID = { at: 168, length: 40 };

/** The volume a file is a LUKS2 header of; null when it is something else. */
export function headerVolume(start: Buffer): string | null {
	if (!start.subarray(0, LUKS2_MAGIC.length).equals(LUKS2_MAGIC)) return null;
	const id = start
		.subarray(LUKS2_ID.at, LUKS2_ID.at + LUKS2_ID.length)
		.toString("latin1")
		.replace(/\0.*$/s, "");
	return DataFsUuid.safeParse(id).success ? id : null;
}

/**
 * Keeps a copy of the header as it is now, and lets go of the ones of this volume from before: they would bring back a key that was
 * taken off. The disk works without it, so a copy that cannot be made is no failure of what was done to the disk: false says so.
 */
async function keepHeader(
	slot: DataSlot,
	volume: string,
	device: string,
	deps: DiskKeyDeps,
): Promise<boolean> {
	const { header } = placeSet(slot, deps.dir);
	const fresh = `${header}.new`;
	try {
		// cryptsetup does not write over a file
		await removeFile(fresh);
		const made = await deps.cryptsetup([
			"luksHeaderBackup",
			"--batch-mode",
			"--header-backup-file",
			fresh,
			"--",
			device,
		]);
		if (made !== 0) return false;
		const handle = await open(fresh, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const start = Buffer.alloc(LUKS2_ID.at + LUKS2_ID.length);
			await handle.read(start, 0, start.length, 0);
			if (headerVolume(start) !== volume) return false;
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(fresh, header);
		await syncFolder(deps.dir);
		for (const one of await keySets(deps.dir, deps.rootUid))
			if (one.volume === volume && one.set.header !== header)
				await removeFile(one.set.header);
		return true;
	} catch {
		return false;
	} finally {
		await removeFile(fresh).catch(() => {});
	}
}

/** Whether the copy at a slot is there and of that volume. */
async function hasHeader(
	slot: DataSlot,
	volume: string,
	deps: DiskKeyDeps,
): Promise<boolean> {
	const { header } = placeSet(slot, deps.dir);
	const start = await readFile(header).catch(() => null);
	return start !== null && headerVolume(start) === volume;
}

async function copyHeader(
	{
		slot,
		volume,
		share,
		uid,
		gid,
	}: Extract<DiskKeyRequest, { action: "copy-header" }>,
	deps: DiskKeyDeps,
): Promise<DiskKeyAnswer> {
	const none: DiskKeyAnswer = { ok: false, refusal: "no-header" };
	if ((await volumeOf(slot, deps)) !== volume) return none;
	const set = placeSet(slot, deps.dir);
	const key = parseRecoveryKey(
		(await readText(set.recovery, deps.rootUid)) ?? "",
	);
	const header = await readFile(set.header).catch(() => null);
	if (key === null || header === null || headerVolume(header) !== volume)
		return none;
	const kind = dataHeader(volume);
	let store: HeaderStore;
	let name: string;
	try {
		store = await deps.store(share, { uid, gid });
		name = await storeHeader(store, header, key, kind, deps.now());
	} catch {
		return { ok: false, refusal: "not-copied" };
	}
	// The new copy is there and reads back. An older one that stays opens with the keys of its time, so that is said.
	return removeOtherHeaderBackups(store, name, kind).then(
		() => ({ ok: true, older: false }),
		() => ({ ok: true, older: true }),
	);
}

/** Whether a key file opens the volume in that keyslot. Keyslot 0 is what a start uses. */
const isKeyOf = async (
	key: string,
	device: string,
	deps: DiskKeyDeps,
	keyslot = 0,
): Promise<boolean> =>
	(await deps.cryptsetup([
		...opens(keyslot),
		"--key-file",
		key,
		"--",
		device,
	])) === 0;

/**
 * The key is looked for by the volume, not by the place: a disk that was forgotten, or set up at another place before, still has
 * its key here. It is copied, so the set it came from stays.
 */
async function fetch(
	{ slot, volume, device }: Extract<DiskKeyRequest, { action: "fetch" }>,
	deps: DiskKeyDeps,
): Promise<DiskKeyAnswer> {
	const here = placeSet(slot, deps.dir);
	const sets = (await keySets(deps.dir, deps.rootUid)).filter(
		(s) => s.volume === volume,
	);
	// the one of the place itself first
	sets.sort(
		(a, b) => Number(b.set.key === here.key) - Number(a.set.key === here.key),
	);
	for (const { set } of sets) {
		if (!(await isKeyOf(set.key, device, deps))) continue;
		const moved = set.key !== here.key;
		if (moved) await replace(slot, deps, () => linkSet(set, here));
		return { ok: true, volume, moved };
	}
	return { ok: true, volume: null, moved: false };
}

async function addRecovery(
	{ slot, volume, device }: Extract<DiskKeyRequest, { action: "recovery" }>,
	deps: DiskKeyDeps,
): Promise<DiskKeyAnswer> {
	if ((await volumeOf(slot, deps)) !== volume) return failed;
	const key = parseRecoveryKey(
		(await readText(diskRecoveryPath(slot, deps.dir), deps.rootUid)) ?? "",
	);
	if (key === null) return failed;
	const secret = recoveryPassphrase(key);
	const added = await deps.cryptsetup(
		[
			"luksAddKey",
			"--batch-mode",
			"--key-slot",
			"1",
			"--key-file",
			diskKeyPath(slot, deps.dir),
			...RECOVERY_PBKDF,
			"--",
			device,
			"-",
		],
		secret,
	);
	if (added !== 0) return failed;
	// A recovery key that does not open the disk is worse than none: the owner would keep it.
	const proven = await deps.cryptsetup(
		[...opens(1), "--key-file=-", "--", device],
		secret,
	);
	if (proven !== 0) return failed;
	return { ok: true, header: await keepHeader(slot, volume, device, deps) };
}

/** The recovery key root left for a slot, or why there is none to use. One that cannot be used is taken away. */
async function leftKey(
	slot: DataSlot,
	deps: DiskKeyDeps,
): Promise<Buffer | DiskKeyRefusal> {
	const left = join(deps.handoff, slot);
	const typed = await readText(left, deps.rootUid);
	if (typed === null) {
		await removeFile(left);
		return "no-key";
	}
	const key = parseRecoveryKey(typed);
	if (key !== null) return key;
	await removeFile(left);
	return "not-a-key";
}

/** Longer than any call it is left for: one that is older was left by a command that was killed. */
const LEFT_MS = 30 * 60_000;
async function clearLeft(
	slot: DataSlot | null,
	deps: DiskKeyDeps,
): Promise<void> {
	for (const one of slot === null ? DATA_SLOTS : [slot]) {
		const path = join(deps.handoff, one);
		const info = await lstat(path).catch(() => null);
		if (info && (slot !== null || deps.now() - info.mtimeMs > LEFT_MS))
			await removeFile(path);
	}
}

/** The recovery key stays for the `adopt` that follows when it fits. */
async function tryRecovery(
	{ slot, device }: Extract<DiskKeyRequest, { action: "try" }>,
	deps: DiskKeyDeps,
): Promise<DiskKeyAnswer> {
	const key = await leftKey(slot, deps);
	if (typeof key === "string") return { ok: false, refusal: key };
	const opened = await deps.cryptsetup(
		[
			"open",
			"--batch-mode",
			"--readonly",
			"--type",
			"luks2",
			"--key-slot",
			"1",
			"--key-file=-",
			"--",
			device,
			dataDiskMapper(slot),
		],
		recoveryPassphrase(key),
	);
	if (opened === 0) return { ok: true };
	await removeFile(join(deps.handoff, slot));
	// An encrypted disk that is not neod's may have no keyslot 1 at all: the recovery key does not open that one either.
	return {
		ok: false,
		refusal:
			opened === WRONG_KEY || opened === NO_KEYSLOT ? "wrong-key" : "failed",
	};
}

/** Keyslots neod does not use otherwise: the new key is in one of them while keyslot 0 changes hands. */
const SPARE_SLOTS = [2, 3, 4] as const;

/**
 * Keyslot 0 holds the key of the system that is gone. The new key is put into a spare keyslot and proven before that one is
 * emptied, so wherever this is cut off two keys open the disk that were both proven, and doing it again carries on.
 */
async function adopt(
	{ slot, volume, device }: Extract<DiskKeyRequest, { action: "adopt" }>,
	deps: DiskKeyDeps,
): Promise<DiskKeyAnswer> {
	const key = await leftKey(slot, deps);
	if (typeof key === "string") return { ok: false, refusal: key };
	await removeFile(join(deps.handoff, slot));
	const recovery = recoveryPassphrase(key);
	const fits = await deps.cryptsetup(
		[...opens(1), "--key-file=-", "--", device],
		recovery,
	);
	if (fits === WRONG_KEY) return { ok: false, refusal: "wrong-key" };
	if (fits !== 0) return failed;

	const file = diskKeyPath(slot, deps.dir);
	const opensIn = (n: number) => isKeyOf(file, device, deps, n);
	const add = async (n: number): Promise<boolean> =>
		(await deps.cryptsetup(
			[
				"luksAddKey",
				"--batch-mode",
				"--key-slot",
				String(n),
				"--key-file=-",
				...KEY_FILE_PBKDF,
				"--",
				device,
				file,
			],
			recovery,
		)) === 0;
	const empty = async (n: number): Promise<boolean> =>
		(await deps.cryptsetup(
			["luksKillSlot", "--batch-mode", "--key-file=-", "--", device, String(n)],
			recovery,
		)) === 0;
	/** The spare keyslot the key of this place opens the disk with. */
	const spareWith = async (): Promise<number | null> => {
		for (const n of SPARE_SLOTS) if (await opensIn(n)) return n;
		return null;
	};

	// An earlier try that was cut off may have put the key of this place into the disk: that one is carried on with.
	let spare: number | null = null;
	let inPlace = false;
	if ((await volumeOf(slot, deps)) === volume) {
		inPlace = await opensIn(0);
		spare = await spareWith();
	}
	if (!inPlace && spare === null) {
		await make(slot, volume, key, deps);
		for (const n of SPARE_SLOTS) {
			if (!(await add(n))) continue;
			if (await opensIn(n)) spare = n;
			else await empty(n);
			break;
		}
		// Asked once more, whatever was answered: a key file that opens the disk is never taken away.
		spare ??= await spareWith();
		if (spare === null) {
			await takeBack(slot, deps);
			return failed;
		}
	}
	if (!inPlace) {
		// It is empty already where an earlier try was cut off here, and then this fails: whether it is free shows in the next step.
		await empty(0);
		if (!(await add(0)) || !(await opensIn(0)))
			return { ok: false, refusal: "half" };
	}
	// The same key twice does no harm, so a spare one that stays is no failure.
	if (spare !== null) await empty(spare);
	return { ok: true, header: await keepHeader(slot, volume, device, deps) };
}

/**
 * The end of `adopt` for a disk whose key is in place already: an earlier run may have been cut off there. A spare keyslot is
 * emptied only when keyslot 0 and that one were both seen to open with this system's key, and the key file is what allows it, so
 * cryptsetup refuses to take the last keyslot it opens. The header is copied again when a keyslot changed or there is no copy.
 */
async function finish(
	{ slot, volume, device }: Extract<DiskKeyRequest, { action: "finish" }>,
	deps: DiskKeyDeps,
): Promise<DiskKeyAnswer> {
	if ((await volumeOf(slot, deps)) !== volume) return failed;
	const file = diskKeyPath(slot, deps.dir);
	if (!(await isKeyOf(file, device, deps))) return failed;
	let changed = false;
	for (const n of SPARE_SLOTS) {
		if (!(await isKeyOf(file, device, deps, n))) continue;
		await deps.cryptsetup([
			"luksKillSlot",
			"--batch-mode",
			"--key-file",
			file,
			"--",
			device,
			String(n),
		]);
		changed = true;
	}
	const header =
		!changed && (await hasHeader(slot, volume, deps))
			? true
			: await keepHeader(slot, volume, device, deps);
	return { ok: true, header };
}

export async function runDiskKeyChild(
	request: DiskKeyRequest,
	deps: DiskKeyDeps,
): Promise<DiskKeyAnswer> {
	switch (request.action) {
		case "make":
			await make(request.slot, request.volume, null, deps);
			return { ok: true };
		case "drop":
			if ((await volumeOf(request.slot, deps)) === request.volume)
				await takeBack(request.slot, deps);
			return { ok: true };
		case "volume":
			return { ok: true, volume: await volumeOf(request.slot, deps) };
		case "known":
			return {
				ok: true,
				volume:
					(await keySets(deps.dir, deps.rootUid)).find(
						(s) => s.volume === request.volume,
					)?.volume ?? null,
			};
		case "clear":
			await clearLeft(request.slot, deps);
			return { ok: true };
		case "finish":
			return finish(request, deps);
		case "has-header":
			return {
				ok: true,
				header: await hasHeader(request.slot, request.volume, deps),
			};
		case "copy-header":
			return copyHeader(request, deps);
		case "fetch":
			return fetch(request, deps);
		case "recovery":
			return addRecovery(request, deps);
		case "try":
			return tryRecovery(request, deps);
		case "adopt":
			return adopt(request, deps);
	}
}

// ---- the program ------------------------------------------------------------------------------------------------------------

/**
 * cryptsetup with a fixed environment. What it prints goes nowhere. A secret is only ever its standard input: any other pipe Node
 * makes is a socket, which a program cannot open by name (`/dev/fd/3`).
 */
export const cryptsetupAt =
	(program: string): DiskKeyDeps["cryptsetup"] =>
	(args, stdin) =>
		new Promise((resolve, reject) => {
			const child = spawn(program, args, {
				stdio: ["pipe", "ignore", "ignore"],
				env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
			});
			const kill = setTimeout(() => child.kill("SIGKILL"), 60_000);
			child.on("error", (error) => {
				clearTimeout(kill);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(kill);
				resolve(code ?? 1);
			});
			// It may end before it read everything: its exit code says what happened.
			child.stdin.on("error", () => {});
			child.stdin.end(stdin ?? "");
		});

async function main(): Promise<void> {
	const request = DiskKeyRequest.parse(JSON.parse(process.argv[2] ?? ""));
	const answer = await runDiskKeyChild(request, {
		dir: DISK_KEYS_DIR,
		handoff: DISK_KEY_HANDOFF,
		rootUid: 0,
		now: Date.now,
		store: async (share, owner) =>
			(await import("../statelock/recovery-host.js")).dataHeaderStore(
				share,
				owner,
			),
		cryptsetup: cryptsetupAt(CRYPTSETUP),
	});
	process.stdout.write(JSON.stringify(answer));
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	main().catch(() => process.exit(2));
