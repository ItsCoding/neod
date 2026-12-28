import { constants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HelperClient } from "@neo/host";
import {
	DataDiskFits,
	DataSlot,
	DriveDevicePath,
	driveLayoutDigest,
} from "@neo/shared";
import {
	DISK_KEY_HANDOFF,
	DISK_KEYS_DIR,
	diskRecoveryPath,
	diskRecoveryUnseenPath,
} from "../helper/disk-key-child.js";
import { readPrebootConfig } from "../preboot-host/config.js";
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
	| { sub: "recovery-key"; slot: DataSlot };

export interface DiskKeysDeps {
	isRoot: () => boolean;
	helper: () => Promise<Pick<HelperClient, "call">>;
	/** The device of the encrypted system disk; null when the system is not encrypted. */
	systemDevice: () => Promise<string | null>;
	/** Runs cryptsetup; the secret goes to its standard input. */
	cryptsetup: (args: string[], stdin: string) => Promise<number>;
	keys: string;
	handoff: string;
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
	const slot = DataSlot.safeParse(rest[0]);
	if (!slot.success) return null;
	if (sub === "recovery-key" && rest.length === 1)
		return { sub, slot: slot.data };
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
});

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
	// An earlier try that was cut off after the key was made does not need the recovery key again.
	const held = await readPrivate(deps.keys, `${slot}.volume`);
	if (held !== null && held === part.uuid) {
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
	try {
		await leave(left, formatRecoveryKey(key));
		await unlock();
	} finally {
		await rm(left, { force: true });
	}
	io.out("This system has a key of its own for the disk now.");
	return EXIT.done;
}

async function showRecoveryKey(
	{ slot }: Extract<DiskKeysCommand, { sub: "recovery-key" }>,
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
	const path = diskRecoveryPath(slot, deps.keys);
	const key = await readPrivate(dirname(path), slot);
	if (key === null) {
		io.err(`There is no recovery key of a disk at ${slot}.`);
		return EXIT.failed;
	}
	io.out(`Recovery key of the disk at ${slot}:`);
	io.out(`  ${key}`);
	io.out("It opens the disk on another system. Keep it away from this server.");
	await rm(diskRecoveryUnseenPath(slot, deps.keys), { force: true });
	return EXIT.done;
}

export async function diskKeysCommand(
	command: DiskKeysCommand,
	io: CliIo,
	deps: DiskKeysDeps,
): Promise<number> {
	if (!deps.isRoot()) {
		io.err(`This needs root: sudo neo disks ${command.sub} ${command.slot}`);
		return EXIT.failed;
	}
	try {
		return command.sub === "use-again"
			? await useAgain(command, io, deps)
			: await showRecoveryKey(command, io, deps);
	} catch (error) {
		io.err(error instanceof Error ? error.message : "The command failed.");
		return EXIT.failed;
	}
}
