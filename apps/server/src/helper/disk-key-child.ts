import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	rename,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DataFsUuid, DataSlot } from "@neo/shared";
import { z } from "zod";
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
//   recovery/<slot>  the recovery key, keyslot 1, as the owner writes it down; <slot>.unseen beside it until it was shown
//   old/             the files of an earlier disk of that place. neod never removes them: without its key only the recovery
//                    key opens that disk

export const DISK_KEYS_DIR = "/etc/neo/disk-keys";
/** Where `sudo neo disks use-again` leaves the recovery key it was given, for one call: memory only, root only. */
export const DISK_KEY_HANDOFF = "/run/neo-disk-unlock";
const KEY_BYTES = 64;
const MAX_TEXT_BYTES = 256;
const CRYPTSETUP = "/usr/sbin/cryptsetup";
/** What cryptsetup says for a key that opens nothing. */
const WRONG_KEY = 2;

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
const volumePath = (slot: DataSlot, dir: string): string =>
	join(dir, `${slot}.volume`);

const Device = z.string().regex(/^\/dev\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const which = { slot: DataSlot, volume: DataFsUuid };

export const DiskKeyRequest = z.discriminatedUnion("action", [
	/** Makes both keys for a volume that is about to be made. */
	z.strictObject({ action: z.literal("make"), ...which }),
	/** Takes them away again, when they are for that volume. */
	z.strictObject({ action: z.literal("drop"), ...which }),
	/** Which volume the keys of a slot are for. */
	z.strictObject({ action: z.literal("volume"), slot: DataSlot }),
	/** Puts the recovery key into keyslot 1 of the volume that was just made. */
	z.strictObject({ action: z.literal("recovery"), ...which, device: Device }),
	/** Gives a volume of an earlier system a key of this one, with the recovery key that was left for it. */
	z.strictObject({ action: z.literal("adopt"), ...which, device: Device }),
]);
export type DiskKeyRequest = z.infer<typeof DiskKeyRequest>;

export const DiskKeyRefusal = z.enum([
	/** No recovery key was left for it. */
	"no-key",
	"not-a-key",
	"wrong-key",
	"failed",
]);
export type DiskKeyRefusal = z.infer<typeof DiskKeyRefusal>;
export const DiskKeyAnswer = z.union([
	z.strictObject({
		ok: z.literal(true),
		volume: DataFsUuid.nullable().optional(),
	}),
	z.strictObject({ ok: z.literal(false), refusal: DiskKeyRefusal }),
]);
export type DiskKeyAnswer = z.infer<typeof DiskKeyAnswer>;

export interface DiskKeyDeps {
	dir: string;
	handoff: string;
	rootUid: number;
	now: () => number;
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
	await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "EEXIST") throw error;
	});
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

/** The volume the keys of a slot are for; null when there are none, or when they were not finished. */
async function volumeOf(
	slot: DataSlot,
	deps: DiskKeyDeps,
): Promise<string | null> {
	const found = DataFsUuid.safeParse(
		await readText(volumePath(slot, deps.dir), deps.rootUid),
	);
	return found.success && (await isThere(diskKeyPath(slot, deps.dir)))
		? found.data
		: null;
}

/** Files of an earlier disk at this place go aside, never away. */
async function setAside(slot: DataSlot, deps: DiskKeyDeps): Promise<void> {
	const old = join(deps.dir, "old");
	const files = [
		[volumePath(slot, deps.dir), "volume"],
		[diskKeyPath(slot, deps.dir), "key"],
		[diskRecoveryPath(slot, deps.dir), "recovery"],
	] as const;
	for (const [path, kind] of files) {
		if (!(await isThere(path))) continue;
		await ownFolder(old, deps.rootUid);
		await rename(path, join(old, `${slot}-${deps.now()}.${kind}`));
	}
	await removeFile(diskRecoveryUnseenPath(slot, deps.dir));
}

async function removeKeys(slot: DataSlot, deps: DiskKeyDeps): Promise<void> {
	await removeFile(volumePath(slot, deps.dir));
	await removeFile(diskKeyPath(slot, deps.dir));
	await removeFile(diskRecoveryUnseenPath(slot, deps.dir));
	await removeFile(diskRecoveryPath(slot, deps.dir));
	await syncFolder(join(deps.dir, "recovery"));
	await syncFolder(deps.dir);
}

/** Writes the keys of a volume; `recovery` is the one the owner typed, null makes a new one. */
async function make(
	slot: DataSlot,
	volume: string,
	recovery: Buffer | null,
	deps: DiskKeyDeps,
): Promise<void> {
	await ownFolder(deps.dir, deps.rootUid);
	await ownFolder(join(deps.dir, "recovery"), deps.rootUid);
	await setAside(slot, deps);
	try {
		await writeNew(diskKeyPath(slot, deps.dir), randomBytes(KEY_BYTES));
		await writeNew(
			diskRecoveryPath(slot, deps.dir),
			`${formatRecoveryKey(recovery ?? newRecoveryKey())}\n`,
		);
		if (recovery === null)
			await writeNew(diskRecoveryUnseenPath(slot, deps.dir), "");
		await writeNew(volumePath(slot, deps.dir), `${volume}\n`);
		await syncFolder(join(deps.dir, "recovery"));
		await syncFolder(deps.dir);
	} catch (error) {
		await removeKeys(slot, deps).catch(() => {});
		throw error;
	}
}

const failed: DiskKeyAnswer = { ok: false, refusal: "failed" };
const opens = (slot: number): string[] => [
	"open",
	"--test-passphrase",
	"--type",
	"luks2",
	"--key-slot",
	String(slot),
];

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
	return proven === 0 ? { ok: true } : failed;
}

async function adopt(
	{ slot, volume, device }: Extract<DiskKeyRequest, { action: "adopt" }>,
	deps: DiskKeyDeps,
): Promise<DiskKeyAnswer> {
	const left = join(deps.handoff, slot);
	const typed = await readText(left, deps.rootUid);
	await removeFile(left);
	if (typed === null) return { ok: false, refusal: "no-key" };
	const key = parseRecoveryKey(typed);
	if (key === null) return { ok: false, refusal: "not-a-key" };
	const stdin = recoveryPassphrase(key);
	const fits = await deps.cryptsetup(
		[...opens(1), "--key-file=-", "--", device],
		stdin,
	);
	if (fits === WRONG_KEY) return { ok: false, refusal: "wrong-key" };
	if (fits !== 0) return failed;
	await make(slot, volume, key, deps);
	// Keyslot 0 holds the key of the system that is gone. The recovery key stays in keyslot 1 throughout, so a cut anywhere here
	// is done again with it. An empty keyslot 0 cannot be emptied: whether it is free shows in the next step.
	await deps.cryptsetup(
		["luksKillSlot", "--batch-mode", "--key-file=-", "--", device, "0"],
		stdin,
	);
	const path = diskKeyPath(slot, deps.dir);
	const added = await deps.cryptsetup(
		[
			"luksAddKey",
			"--batch-mode",
			"--key-slot",
			"0",
			"--key-file=-",
			...KEY_FILE_PBKDF,
			"--",
			device,
			path,
		],
		stdin,
	);
	if (
		added === 0 &&
		(await deps.cryptsetup([...opens(0), "--key-file", path, "--", device])) ===
			0
	)
		return { ok: true };
	await removeKeys(slot, deps);
	return failed;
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
				await removeKeys(request.slot, deps);
			return { ok: true };
		case "volume":
			return { ok: true, volume: await volumeOf(request.slot, deps) };
		case "recovery":
			return addRecovery(request, deps);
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
			const kill = setTimeout(() => child.kill("SIGKILL"), 2 * 60_000);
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
		cryptsetup: cryptsetupAt(CRYPTSETUP),
	});
	process.stdout.write(JSON.stringify(answer));
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	main().catch(() => process.exit(2));
