import { createHash, hkdfSync } from "node:crypto";
import { decrypt, encrypt } from "../secrets/cipher.js";

// The UEFI and TPM state of a backup may be sealed with neo's data key (D9). The job that writes or reads a backup runs
// in a sandbox that cannot see the key file, so it gets a key derived for that one backup (HKDF-SHA256 of the data key,
// the backup id as context): it opens the files of that backup and nothing else, and the data key itself never leaves
// the server. The file name is bound as AAD, so a file moved to another name or another backup does not open.

/** The key for one backup's firmware files. */
export function backupFirmwareKey(dataKey: Buffer, backupId: string): Buffer {
	return Buffer.from(
		hkdfSync(
			"sha256",
			dataKey,
			Buffer.alloc(0),
			`neo-backup-firmware:${backupId}`,
			32,
		),
	);
}

/** First 16 hex characters of the SHA-256 of the data key: tells a restore whether this install has the right key. */
export function keyFingerprint(dataKey: Buffer): string {
	return createHash("sha256").update(dataKey).digest("hex").slice(0, 16);
}

const aad = (backupId: string, file: string): string =>
	`neo-backup:${backupId}:${file}`;

/** Seals one firmware file. `file` is the name it is stored under (`nvram.qcow2.enc`, `tpm/<name>.enc`). */
export function sealFirmware(
	key: Buffer,
	backupId: string,
	file: string,
	content: Buffer,
): string {
	return encrypt(key, content.toString("base64"), aad(backupId, file));
}

export function openFirmware(
	key: Buffer,
	backupId: string,
	file: string,
	blob: string,
): Buffer {
	return Buffer.from(decrypt(key, blob, aad(backupId, file)), "base64");
}
