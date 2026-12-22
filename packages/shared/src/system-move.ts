import { z } from "zod";
import { PartUuid } from "./preboot.js";

// The record of a move of the system to another disk: `/etc/neo/system-move.json`. The shell tool `install/tools/system-move/` writes it
// (`move_record_write`: one key per line, 0644 root, at most 4 KiB, atomically), the root helper reads it (`readMoveRecord`) and decides from
// it which disks neod may not change (Disk › Drives) and when the old system disk may be erased. No secret is in it. A disk is always
// identified by serial AND partition table id, never by its `/dev` name (an NVMe and a SATA disk can swap names between boots).

/** The longest record the helper reads (the writer refuses a larger one). */
export const SYSTEM_MOVE_RECORD_MAX_BYTES = 4096;

/** What the writer allows in a value: letters, digits, space and `. _ : / , -`. */
const Value = (max: number) =>
	z
		.string()
		.max(max)
		.regex(/^[A-Za-z0-9 ._:/,-]*$/);

const Ms = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const SystemMoveIdentity = z.strictObject({
	path: Value(128),
	/** May be empty: the pre-record of a `prepare` that was cut before the table existed (matches on the serial alone). */
	serial: Value(128),
	model: Value(128),
	tableId: Value(64),
	sizeBytes: Ms,
	partUuids: z.array(PartUuid).max(8),
});
export type SystemMoveIdentity = z.infer<typeof SystemMoveIdentity>;

/** The states a record can be in, by the role of the root it was written on. */
export const SOURCE_STATES = [
	"preparing",
	"copied",
	"superseded",
	"way-back",
] as const;
export const TARGET_STATES = ["trial", "kept", "erased"] as const;

/** How the old disk was wiped (written with `erased`). A short code: the record's values allow no brackets or quotes. */
export const EraseMethod = z.enum([
	"nvme-format-crypto",
	"nvme-format-user",
	"nvme-sanitize",
	"ata-secure-erase-enhanced",
	"ata-secure-erase",
	"blkdiscard-secure",
	"blkdiscard-zero",
	"zero-fill",
]);
export type EraseMethod = z.infer<typeof EraseMethod>;

export const SystemMoveRecord = z
	.strictObject({
		version: z.literal(1),
		role: z.enum(["source", "target"]),
		state: z.enum([...SOURCE_STATES, ...TARGET_STATES]),
		mode: z.enum(["encrypted", "plain"]),
		startedAt: Ms,
		cutoverAt: Ms.nullable(),
		finishedAt: Ms.nullable(),
		/** The earliest time the old disk may be erased (finish + 7 days); null before `finish`. */
		keepUntil: Ms.nullable(),
		source: SystemMoveIdentity,
		target: SystemMoveIdentity,
		/**
		 * Written by neod right before the first destructive call of an erase of the old disk (and kept): the erase was started. After a
		 * stopped or failed erase the disk has no partition table any more, and this is what lets neod know it again (together with its
		 * serial, size, model and `eraseDriveId`) so that the erase can be repeated. A disk that was never erased has neither.
		 */
		eraseStartedAt: Ms.optional(),
		/** The `id` of the old disk as `disk.drives` named it when the erase started (carries the WWN when the disk has one). */
		eraseDriveId: Value(128).optional(),
		/** Written by neod when the old disk was erased (`erased` is written last). */
		erasedAt: Ms.optional(),
		method: EraseMethod.optional(),
		/**
		 * Set before neod puts the temporary ATA password `neod` on the old disk (firmware secure erase) and removed when it is gone, so
		 * that a cut in between can be unlocked by a second run (`hdparm --security-disable neod`). Not a secret: the word is fixed.
		 */
		ataPasswordSet: z.literal("neod").optional(),
	})
	.superRefine((record, ctx) => {
		const allowed: readonly string[] =
			record.role === "source" ? SOURCE_STATES : TARGET_STATES;
		if (!allowed.includes(record.state))
			ctx.addIssue({
				code: "custom",
				path: ["state"],
				message: `The state ${record.state} does not belong to the role ${record.role}`,
			});
	});
export type SystemMoveRecord = z.infer<typeof SystemMoveRecord>;

/** The sentence of a method, as the card, the dialog and the result show it. */
export const ERASE_METHOD_TEXT: Record<EraseMethod, string> = {
	"nvme-format-crypto": "NVMe format with cryptographic erase",
	"nvme-format-user": "NVMe format with user-data erase",
	"nvme-sanitize": "NVMe sanitize",
	"ata-secure-erase-enhanced": "firmware secure erase (enhanced)",
	"ata-secure-erase": "firmware secure erase",
	"blkdiscard-secure": "secure discard of every block",
	"blkdiscard-zero": "zeroing by the drive (discard with zeroes)",
	"zero-fill": "zeros only: remapped blocks may keep old data",
};

/** What the erase of the old system disk reports while it runs. */
export const SystemMoveEraseProgress = z.strictObject({
	step: z.string().max(120),
	bytes: Ms,
	total: Ms,
});
export type SystemMoveEraseProgress = z.infer<typeof SystemMoveEraseProgress>;

export const SystemMoveEraseResult = z.strictObject({
	ok: z.literal(true),
	method: EraseMethod,
	/** One or two sentences: the method, and why a stronger one was not used (a frozen drive, no support). */
	note: z.string().max(400),
});
export type SystemMoveEraseResult = z.infer<typeof SystemMoveEraseResult>;

/** The helper's kill timer for the erase of the old disk: a big SATA disk needs hours (firmware erase, or a zero fill at 150 MB/s). */
export const SYSTEM_MOVE_ERASE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
