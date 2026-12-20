import {
	createCipheriv,
	createDecipheriv,
	hkdfSync,
	randomBytes,
} from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rm,
	stat,
} from "node:fs/promises";
import { join } from "node:path";

// Backups of the LUKS header (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 4). A damaged header is the one
// thing that makes the encrypted volume unreadable for good, so a copy of it lives on the backup share. The header holds the
// keyslots: whoever has the copy and a password that was valid when it was made can open the disk. So the copy is encrypted
// with a key from the RECOVERY key (AES-256-GCM, key = HKDF-SHA256(recovery key, info "neo-luks-header")), which is never on
// the NAS, and the file name carries nothing but the date. After a password change the older copies are deleted: they would
// still accept the old password.
//
// File: MAGIC (12 bytes) | nonce (12) | ciphertext | tag (16); the magic is the authenticated data.

export const HEADER_MAGIC = Buffer.from("NEOLUKSHDR1\n", "utf8");
const HEADER_INFO = "neo-luks-header";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** A LUKS2 header with its default metadata is 16 MiB; anything far above that is not one. */
export const HEADER_MAX_BYTES = 64 * 1024 * 1024;

/** The folder of the copies at the top of the backup share (a sibling of the restic repository, so restic never sees it). */
export const HEADER_FOLDER = "neo-luks-header";

/** `neo-luks-header-<yyyymmdd>-<hhmmss>.bin.enc` (UTC): no host, stack, VM or share name in it. */
export const HEADER_FILE = /^neo-luks-header-\d{8}-\d{6}\.bin\.enc$/;

export function headerBackupName(ms: number): string {
	const iso = new Date(ms).toISOString();
	return `neo-luks-header-${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}.bin.enc`;
}

export class HeaderBackupError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "HeaderBackupError";
	}
}

function headerKey(recoveryKey: Buffer): Buffer {
	if (recoveryKey.length !== 32)
		throw new HeaderBackupError("a recovery key is 32 bytes");
	return Buffer.from(
		hkdfSync("sha256", recoveryKey, Buffer.alloc(0), HEADER_INFO, 32),
	);
}

/** Encrypts a header backup (the bytes `cryptsetup luksHeaderBackup` wrote). */
export function encryptHeader(header: Buffer, recoveryKey: Buffer): Buffer {
	if (header.length === 0 || header.length > HEADER_MAX_BYTES)
		throw new HeaderBackupError("that is not a LUKS header backup");
	const nonce = randomBytes(NONCE_BYTES);
	const cipher = createCipheriv("aes-256-gcm", headerKey(recoveryKey), nonce);
	cipher.setAAD(HEADER_MAGIC);
	return Buffer.concat([
		HEADER_MAGIC,
		nonce,
		cipher.update(header),
		cipher.final(),
		cipher.getAuthTag(),
	]);
}

/** The header out of an encrypted copy. A wrong key and a damaged file fail the same way, and say so. */
export function decryptHeader(file: Buffer, recoveryKey: Buffer): Buffer {
	const fail = () =>
		new HeaderBackupError(
			"the recovery key does not open this file, or the file is damaged",
		);
	if (
		file.length < HEADER_MAGIC.length + NONCE_BYTES + TAG_BYTES + 1 ||
		file.length > HEADER_MAX_BYTES + 64 ||
		!file.subarray(0, HEADER_MAGIC.length).equals(HEADER_MAGIC)
	)
		throw new HeaderBackupError("that is not an encrypted LUKS header backup");
	const nonce = file.subarray(
		HEADER_MAGIC.length,
		HEADER_MAGIC.length + NONCE_BYTES,
	);
	const sealed = file.subarray(HEADER_MAGIC.length + NONCE_BYTES);
	try {
		const decipher = createDecipheriv(
			"aes-256-gcm",
			headerKey(recoveryKey),
			nonce,
			{ authTagLength: TAG_BYTES },
		);
		decipher.setAAD(HEADER_MAGIC);
		decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
		return Buffer.concat([
			decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)),
			decipher.final(),
		]);
	} catch {
		throw fail();
	}
}

/** Where the copies are kept (the backup share, in the host's view). */
export interface HeaderStore {
	/** For messages: where the copies are. */
	where: string;
	/** Writes the copy (to the share's own disk: flushed before it returns). */
	write(name: string, data: Buffer): Promise<void>;
	/** The bytes the share holds under that name. */
	read(name: string): Promise<Buffer>;
	list(): Promise<{ name: string; size: number; at: number }[]>;
	remove(name: string): Promise<void>;
}

/** A folder only root can enter (on tmpfs), for the secrets and the plain header while a command runs. Removed in every case. */
export interface PrivateDir {
	path: string;
	/** Overwrites what is in it with zeros and removes it. */
	remove(): Promise<void>;
}

/** Overwrites a file with zeros where it is (same file, same size: the pages that held the secret are written over, not freed). */
export async function wipeFile(path: string): Promise<void> {
	const size = (await stat(path)).size;
	if (size === 0) return;
	const file = await open(path, "r+");
	try {
		await file.write(Buffer.alloc(Math.min(size, HEADER_MAX_BYTES)), 0);
		await file.sync();
	} finally {
		await file.close();
	}
}

export async function makePrivateDir(root: string): Promise<PrivateDir> {
	await mkdir(root, { recursive: true, mode: 0o700 });
	const path = await mkdtemp(join(root, "tmp-"));
	await chmod(path, 0o700);
	return {
		path,
		async remove() {
			// The files hold secrets (the plain header, a new password): overwritten in place before they are unlinked.
			for (const name of await readdir(path).catch(() => [])) {
				await wipeFile(join(path, name)).catch(() => {});
			}
			await rm(path, { recursive: true, force: true });
		},
	};
}

export interface HeaderBackupDeps {
	/** `/dev/disk/by-partuuid/<uuid>` */
	device: string;
	/** Runs cryptsetup with this argv (no secret in it); resolves with the exit code. */
	cryptsetup(args: string[]): Promise<number>;
	makePrivateDir(): Promise<PrivateDir>;
	store: HeaderStore;
	now(): number;
}

/**
 * Makes a header backup: `luksHeaderBackup` to a file in a private tmpfs folder, encrypted, written to the store under its dated
 * name. The plain header is gone from the tmpfs folder in every case. Returns the file name.
 */
export async function writeHeaderBackup(
	deps: HeaderBackupDeps,
	recoveryKey: Buffer,
): Promise<string> {
	const dir = await deps.makePrivateDir();
	try {
		const plain = join(dir.path, "header");
		const code = await deps.cryptsetup([
			"luksHeaderBackup",
			deps.device,
			"--header-backup-file",
			plain,
		]);
		if (code !== 0)
			throw new HeaderBackupError(
				`cryptsetup could not read the LUKS header (exit code ${code})`,
			);
		const header = await readFile(plain);
		const encrypted = encryptHeader(header, recoveryKey);
		const name = headerBackupName(deps.now());
		await deps.store.write(name, encrypted);
		// Read back from the share and compared with the header cryptsetup wrote: a rename that succeeded does not prove that the
		// bytes are on the NAS. Only a copy that reads back is a backup; the caller deletes the older ones after this returns.
		let same = false;
		try {
			same = decryptHeader(await deps.store.read(name), recoveryKey).equals(
				header,
			);
		} catch {
			same = false;
		}
		if (!same) {
			await deps.store.remove(name).catch(() => {});
			throw new HeaderBackupError(
				"the copy on the share does not read back the same as the header",
			);
		}
		return name;
	} finally {
		await dir.remove();
	}
}

/** Deletes every header backup of the store except `keep`; returns the names removed. A copy that cannot be deleted is named in the error. */
export async function removeOtherHeaderBackups(
	store: HeaderStore,
	keep: string,
): Promise<string[]> {
	const removed: string[] = [];
	const failed: string[] = [];
	for (const entry of await store.list()) {
		if (entry.name === keep || !HEADER_FILE.test(entry.name)) continue;
		try {
			await store.remove(entry.name);
			removed.push(entry.name);
		} catch {
			failed.push(entry.name);
		}
	}
	if (failed.length > 0)
		throw new HeaderBackupError(
			`could not delete the older header backup${failed.length === 1 ? "" : "s"} ${failed.join(", ")}`,
		);
	return removed;
}
