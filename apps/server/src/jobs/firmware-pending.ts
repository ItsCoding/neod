import { createHash } from "node:crypto";
import {
	chmodSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BoxId, FirmwareFingerprint } from "@neo/shared";
import { z } from "zod";

// The UEFI and TPM state a restore has in flight. A restore writes `firmware-pending.json` in its own folder BEFORE it stages the state
// on the box, and drops it when the state is settled (kept copy removed) or put back. A panel that was killed, or a box that was away
// during the undo, leaves it: the server finds it (`BackupService.recoverFirmware`) and decides by what the box says, never by the
// note alone. The note owns the kept copy on the box (`.neo-prev`/`.neo-none`): it goes only after that copy is settled or put back.
// Plain bookkeeping: names, and the SHA-256 of the firmware files (no secret, no firmware bytes).

export const FirmwarePending = z.strictObject({
	box: BoxId,
	machine: z.string().min(1).max(100),
	uuid: z.string().min(1).max(64),
	/** An overwrite keeps the old state beside the new one until `settle`; a new machine has none to keep. */
	overwrite: z.boolean(),
	/** The disks the restore made (volume names): the machine is "on the restored disks" when its definition names one. */
	volumes: z.array(z.string().min(1).max(250)).max(64),
	/** The disks the restore replaces: the machine is "on its old disks" when its definition names one of these. */
	oldVolumes: z
		.array(
			z.strictObject({
				pool: z.string().min(1).max(250),
				volume: z.string().min(1).max(250),
			}),
		)
		.max(64)
		.default([]),
	/** The owner keeps the old disks (safety copy): the kept firmware state does not wait for them to go. */
	oldDisksKept: z.boolean().default(false),
	/** The live files before the stage: a commit by the check needs them unchanged (nothing the guest wrote since is replaced). */
	before: FirmwareFingerprint.optional(),
	/** The live files right after the commit: a revert by the check needs them unchanged. */
	after: FirmwareFingerprint.optional(),
});
export type FirmwarePending = z.infer<typeof FirmwarePending>;

const FILE = "firmware-pending.json";

export function writeFirmwarePending(
	dir: string,
	note: z.input<typeof FirmwarePending>,
): void {
	const tmp = join(dir, `${FILE}.tmp`);
	writeFileSync(tmp, JSON.stringify(FirmwarePending.parse(note)), {
		mode: 0o600,
	});
	chmodSync(tmp, 0o600);
	// one rename: a reader (or a crash) sees no file or the whole one
	renameSync(tmp, join(dir, FILE));
}

/** The note of a job folder (null for a missing or unreadable one). */
export function readFirmwarePending(dir: string): FirmwarePending | null {
	try {
		const parsed = FirmwarePending.safeParse(
			JSON.parse(readFileSync(join(dir, FILE), "utf8")),
		);
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** Removes the note (the state is settled or put back). */
export function dropFirmwarePending(dir: string): void {
	rmSync(join(dir, FILE), { force: true });
	rmSync(join(dir, `${FILE}.tmp`), { force: true });
}

const sha256 = (base64: string) =>
	createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");

/** The fingerprint of firmware state as `vm.firmware.read` returns it (the helper takes the same one of the files). */
export function fingerprintOf(state: {
	nvram: string | null;
	tpm: { name: string; data: string }[] | null;
}): FirmwareFingerprint {
	const out: FirmwareFingerprint = {};
	if (state.nvram !== null) out.nvram = sha256(state.nvram);
	for (const file of state.tpm ?? [])
		out[`tpm/${file.name}`] = sha256(file.data);
	return out;
}

/**
 * The live files after a commit of `staged` over `before`: a staged NVRAM replaces the NVRAM, staged TPM files replace ALL the TPM
 * files (the helper moves the others aside), and what is not staged stays as it was.
 */
export function fingerprintAfter(
	before: FirmwareFingerprint,
	staged: { nvram: string | null; tpm: { name: string; data: string }[] },
): FirmwareFingerprint {
	return fingerprintOver(before, fingerprintOf(staged));
}

/** `fingerprintAfter` where only the fingerprint of what was staged is known. */
export function fingerprintOver(
	before: FirmwareFingerprint,
	staged: FirmwareFingerprint,
): FirmwareFingerprint {
	const tpm = Object.keys(staged).some((key) => key.startsWith("tpm/"));
	const out: FirmwareFingerprint = {};
	for (const [key, value] of Object.entries(before))
		if (!(tpm && key.startsWith("tpm/"))) out[key] = value;
	return { ...out, ...staged };
}
