import { constants, rmSync } from "node:fs";
import { lstat, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { HelperClient } from "@neo/host";
import {
	DataDiskFits,
	DataFsUuid,
	DataSlot,
	DriveDevicePath,
	driveLayoutDigest,
} from "@neo/shared";
import {
	DISK_KEY_HANDOFF,
	DISK_KEYS_DIR,
	headerVolume,
	keySets,
} from "../helper/disk-key-child.js";
import { readPrebootConfig } from "../preboot-host/config.js";
import {
	DATA_HEADER_INFO,
	decryptHeader,
	HEADER_MAX_BYTES,
} from "../statelock/header-backup.js";
import {
	formatRecoveryKey,
	luksSecretOf,
	parseRecoveryKey,
} from "../statelock/recovery.js";
import { readPrivate, runCryptsetup } from "../statelock/recovery-host.js";
import { EXIT } from "./exit.js";
import type { CliIo } from "./neo.js";

// `sudo neo disks use-again` and `sudo neo disks recovery-key`: the two commands that handle a key of an encrypted data disk. They
// run as root and never open neod's database; the service user, the root helper's socket and the panel never see a key. One that
// is typed goes into a file only root can read, in memory, for the helper's one call.

export type DiskKeysCommand =
	| {
			sub: "use-again";
			slot: DataSlot;
			partition: string;
			/** What `neo disks fits` said as the service user, who has the database; null when it was not asked. */
			fits: DataDiskFits | null;
	  }
	/** `volume`: an earlier disk of that place, by the id its partition shows. */
	| { sub: "recovery-key"; slot: DataSlot; volume: string | null }
	/** Opens a copy of a header from the backup share, to put it back with cryptsetup. */
	| { sub: "read-header"; copy: string; to: string };

export interface DiskKeysDeps {
	isRoot: () => boolean;
	helper: () => Promise<Pick<HelperClient, "call">>;
	/** The device of the encrypted system disk; null when the system is not encrypted. */
	systemDevice: () => Promise<string | null>;
	/** Runs cryptsetup; the secret goes to its standard input. */
	cryptsetup: (args: string[], stdin: string) => Promise<number>;
	keys: string;
	handoff: string;
	/** Runs `work` when this command is told to stop (Ctrl-C, a closed connection), then ends it. Answers how to call that off. */
	onKill: (work: () => void) => () => void;
}

/** `only=<id>` or `not=<id>,<id>`: how install/bin/neo hands it from the service user's half to root's. */
export const fitsText = (fits: DataDiskFits): string =>
	"only" in fits ? `only=${fits.only}` : `not=${fits.not.join(",")}`;
function parseFits(text: string): DataDiskFits | null {
	const [, how, ids = ""] = /^(only|not)=(.*)$/.exec(text) ?? [];
	const parsed = DataDiskFits.safeParse(
		how === "only"
			? { only: ids }
			: how && { not: ids.split(",").filter((id) => id !== "") },
	);
	return parsed.success ? parsed.data : null;
}

export function parseDiskKeys(
	sub: string,
	rest: string[],
): DiskKeysCommand | null {
	if (sub === "read-header") {
		const [copy, to] = rest;
		// install/bin/neo runs this from another folder, so only a whole path says which file is meant
		return copy?.startsWith("/") && to?.startsWith("/") && rest.length === 2
			? { sub, copy, to }
			: null;
	}
	const slot = DataSlot.safeParse(rest[0]);
	if (!slot.success) return null;
	if (sub === "recovery-key" && rest.length <= 2) {
		const volume = DataFsUuid.nullable().safeParse(rest[1] ?? null);
		return volume.success
			? { sub, slot: slot.data, volume: volume.data }
			: null;
	}
	const partition = DriveDevicePath.safeParse(rest[1]);
	if (sub !== "use-again" || rest.length > 3 || !partition.success) return null;
	const fits = rest[2] === undefined ? null : parseFits(rest[2]);
	return rest[2] !== undefined && fits === null
		? null
		: { sub, slot: slot.data, partition: partition.data, fits };
}

export const realDiskKeysDeps = (env: NodeJS.ProcessEnv): DiskKeysDeps => ({
	isRoot: () => process.getuid?.() === 0,
	helper: async () => {
		const { createRealHelper } = await import("@neo/host");
		return createRealHelper(
			env.NEO_HELPER_SOCKET ? { socket: env.NEO_HELPER_SOCKET } : {},
		);
	},
	systemDevice: async () => {
		const conf = await readPrebootConfig();
		return conf && `/dev/disk/by-partuuid/${conf.partUuid.toLowerCase()}`;
	},
	cryptsetup: runCryptsetup,
	keys: DISK_KEYS_DIR,
	handoff: DISK_KEY_HANDOFF,
	onKill: (work) => {
		const end = (_signal: string, code: number) => {
			work();
			process.exit(128 + code);
		};
		const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
		for (const signal of signals) process.once(signal, end);
		return () => {
			for (const signal of signals) process.off(signal, end);
		};
	},
});

const uid = (): number => process.getuid?.() ?? 0;

/** Leaves a recovery key where only root, and so only the helper's child, can read it. */
async function leave(path: string, key: string): Promise<void> {
	const folder = dirname(path);
	await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "EEXIST") throw error;
	});
	const info = await lstat(folder);
	if (
		!info.isDirectory() ||
		info.uid !== process.getuid?.() ||
		(info.mode & 0o077) !== 0
	)
		throw new Error(
			`${folder} is not root's alone. Remove it, then try again.`,
		);
	await rm(path, { force: true });
	const handle = await open(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW,
		0o600,
	);
	try {
		await handle.writeFile(key);
	} finally {
		await handle.close();
	}
}

async function useAgain(
	{ slot, partition, fits }: Extract<DiskKeysCommand, { sub: "use-again" }>,
	io: CliIo,
	deps: DiskKeysDeps,
): Promise<number> {
	if (fits === null) {
		io.err(`Run this as: sudo neo disks use-again ${slot} ${partition}`);
		return EXIT.failed;
	}
	const helper = await deps.helper();
	const { drives } = await helper.call("disk.drives", {});
	const drive = drives.find((d) =>
		d.partitions.some((p) => p.path === partition),
	);
	const part = drive?.partitions.find((p) => p.path === partition);
	if (!drive || part?.fsType !== "crypto_LUKS") {
		io.err(`${partition} is not an encrypted partition of a drive here.`);
		return EXIT.failed;
	}
	const unlock = () =>
		helper.call("datadisk.unlock", {
			driveId: drive.id,
			expect: driveLayoutDigest(drive),
			partition,
			slot,
			fits,
		});
	// A disk that was forgotten, or whose key was made by an earlier try that was cut off, does not need the recovery key.
	const sets = await keySets(deps.keys, uid());
	if (sets.some((s) => s.volume === part.uuid)) {
		const done = await unlock().then(
			() => true,
			() => false,
		);
		if (done) return EXIT.done;
	}
	const typed = await io.readSecret?.("Recovery key of the disk: ");
	const key = parseRecoveryKey(typed ?? "");
	if (key === null) {
		io.err("That is not a recovery key. Check it for typing mistakes.");
		return EXIT.failed;
	}
	const left = join(deps.handoff, slot);
	const callOff = deps.onKill(() => rmSync(left, { force: true }));
	try {
		await leave(left, formatRecoveryKey(key));
		await unlock();
	} finally {
		await rm(left, { force: true });
		callOff();
	}
	io.out("This system has a key of its own for the disk now.");
	return EXIT.done;
}

async function showRecoveryKey(
	{ slot, volume }: Extract<DiskKeysCommand, { sub: "recovery-key" }>,
	io: CliIo,
	deps: DiskKeysDeps,
): Promise<number> {
	const device = await deps.systemDevice();
	if (device === null) {
		io.err(
			"This system is not encrypted, so its data disks have no recovery key.",
		);
		return EXIT.failed;
	}
	const secret = (await io.readSecret?.("Password of the system disk: ")) ?? "";
	if (secret === "") {
		io.err("No password given.");
		return EXIT.failed;
	}
	const code = await deps.cryptsetup(
		[
			"open",
			"--test-passphrase",
			"--type",
			"luks2",
			"--key-file=-",
			"--",
			device,
		],
		luksSecretOf(secret),
	);
	if (code !== 0) {
		// 2 is "no key available with this passphrase"
		io.err(
			code === 2 ? "Wrong password." : "The password could not be checked.",
		);
		return EXIT.failed;
	}
	const sets = await keySets(deps.keys, uid());
	const at = sets.find((s) =>
		volume === null
			? s.slot === slot && s.since === null
			: s.slot === slot && s.volume === volume,
	);
	const key =
		at &&
		(await readPrivate(dirname(at.set.recovery), basename(at.set.recovery)));
	if (at && key) {
		io.out(
			`Recovery key of the disk ${at.since === null ? `at ${slot}` : `that was at ${slot} before`} (lsblk -f shows its partition with the id ${at.volume}):`,
		);
		io.out(`  ${key}`);
		io.out(
			"It opens the disk on another system. Keep it away from this server.",
		);
		await rm(at.set.unseen, { force: true });
	} else
		io.err(
			`There is no recovery key of ${volume === null ? "a disk" : "that disk"} at ${slot}.`,
		);
	const here = new Set(
		sets.filter((s) => s.since === null).map((s) => s.volume),
	);
	const older = new Set(
		sets
			.filter((s) => s.slot === slot && s.volume !== at?.volume)
			.map((s) => s.volume)
			.filter((id) => !here.has(id)),
	);
	for (const id of older)
		io.out(
			`The key of an earlier disk is kept too: sudo neo disks recovery-key ${slot} ${id}`,
		);
	return at && key ? EXIT.done : EXIT.failed;
}

async function readHeader(
	{ copy, to }: Extract<DiskKeysCommand, { sub: "read-header" }>,
	io: CliIo,
): Promise<number> {
	const info = await lstat(copy).catch(() => null);
	if (!info?.isFile() || info.size > HEADER_MAX_BYTES + 1024) {
		io.err(`${copy} is not a copy of a header.`);
		return EXIT.failed;
	}
	const key = parseRecoveryKey(
		(await io.readSecret?.("Recovery key of the disk: ")) ?? "",
	);
	if (key === null) {
		io.err("That is not a recovery key. Check it for typing mistakes.");
		return EXIT.failed;
	}
	const header = decryptHeader(await readFile(copy), key, DATA_HEADER_INFO);
	const volume = headerVolume(header);
	if (volume === null) {
		io.err("There is no header of a disk in that file.");
		return EXIT.failed;
	}
	// never over something that is there, and for root alone: it opens the disk together with its key
	await writeFile(to, header, { flag: "wx", mode: 0o600 });
	io.out(
		`${to} is the header of the encrypted partition with the id ${volume}.`,
	);
	io.out(
		"Put it back only on that partition: docs/disk.md says how to be sure. Remove the file afterwards.",
	);
	return EXIT.done;
}

export async function diskKeysCommand(
	command: DiskKeysCommand,
	io: CliIo,
	deps: DiskKeysDeps,
): Promise<number> {
	if (!deps.isRoot()) {
		io.err(
			`This needs root: sudo neo disks ${command.sub} ${"slot" in command ? command.slot : `${command.copy} ${command.to}`}`,
		);
		return EXIT.failed;
	}
	try {
		if (command.sub === "read-header") return await readHeader(command, io);
		return command.sub === "use-again"
			? await useAgain(command, io, deps)
			: await showRecoveryKey(command, io, deps);
	} catch (error) {
		io.err(error instanceof Error ? error.message : "The command failed.");
		return EXIT.failed;
	}
}
