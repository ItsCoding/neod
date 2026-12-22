import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
	type Drive,
	SYSTEM_MOVE_RECORD_MAX_BYTES,
	type SystemMoveIdentity,
	type SystemMoveInfo,
	SystemMoveRecord,
} from "@neo/shared";
import { SYSTEM_MOVE_RECORD } from "./paths.js";

// What the root helper knows about a move of the system to another disk (install/tools/system-move/): the record file, and from it which
// drives Disk › Drives must not offer for a change. The rule fails closed: a record that cannot be read or does not make sense locks every
// internal drive that holds nothing yet (`moveRecordBroken`), because a wrong guess could format the way back or the new system.

export interface MoveRecordDeps {
	path: string;
	/** The uid that must own the record (0). Tests use their own. */
	rootUid: number;
}

export const defaultMoveRecordDeps = (): MoveRecordDeps => ({
	path: SYSTEM_MOVE_RECORD,
	rootUid: 0,
});

export interface MoveRecordRead {
	record: SystemMoveRecord | null;
	/** The file is there but cannot be trusted or understood. */
	broken: boolean;
}

/**
 * Reads the record. Missing: `{null, false}`. A link, a file root does not own, one others can write, a file of more than 4 KiB, text
 * that is no JSON or does not fit `SystemMoveRecord`: `{null, true}`. The file is opened with O_NOFOLLOW and checked on the open
 * descriptor, so it cannot be swapped between the check and the read.
 */
export async function readMoveRecord(
	deps: MoveRecordDeps = defaultMoveRecordDeps(),
): Promise<MoveRecordRead> {
	const broken: MoveRecordRead = { record: null, broken: true };
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(
			deps.path,
			constants.O_RDONLY |
				constants.O_NOFOLLOW |
				constants.O_NONBLOCK |
				constants.O_NOCTTY,
		);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? { record: null, broken: false }
			: broken;
	}
	try {
		const info = await handle.stat();
		if (
			!info.isFile() ||
			info.uid !== deps.rootUid ||
			(info.mode & 0o022) !== 0 ||
			info.size > SYSTEM_MOVE_RECORD_MAX_BYTES
		)
			return broken;
		const buffer = Buffer.alloc(info.size);
		let read = 0;
		while (read < info.size) {
			const { bytesRead } = await handle.read(
				buffer,
				read,
				info.size - read,
				read,
			);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		const parsed = SystemMoveRecord.safeParse(
			JSON.parse(buffer.subarray(0, read).toString("utf8")),
		);
		return parsed.success ? { record: parsed.data, broken: false } : broken;
	} catch {
		return broken;
	} finally {
		await handle.close().catch(() => {});
	}
}

/**
 * Whether a drive is the disk of an identity: the serial AND the partition table id both match. An empty value in the record (the
 * pre-record of a `prepare` that was cut before the table existed) matches on the other one alone; an identity with neither matches
 * nothing. The `/dev` name is never looked at.
 */
export function matchesIdentity(
	drive: Pick<Drive, "serial" | "tableId">,
	id: Pick<SystemMoveIdentity, "serial" | "tableId">,
): boolean {
	if (id.serial === "" && id.tableId === "") return false;
	if (id.serial !== "" && drive.serial !== id.serial) return false;
	if (id.tableId !== "" && (drive.tableId ?? "") !== id.tableId) return false;
	return true;
}

const identifiable = (id: SystemMoveIdentity): boolean =>
	id.serial !== "" || id.tableId !== "";

/** What `moveFacts` and the erase may look at of a drive; the fields after `tableId` are needed for the blank-disk rule only. */
export type MoveDrive = Pick<Drive, "id" | "path" | "serial" | "tableId"> &
	Partial<Pick<Drive, "model" | "sizeBytes" | "table" | "partitions" | "use">>;

/** The record keeps only letters, digits, space and `. _ : / , -` (what its writer allows): compare what the record can hold. */
const recordable = (text: string | null | undefined): string =>
	(text ?? "").replace(/[^A-Za-z0-9 ._:/,-]/g, "").trim();

/**
 * The old system disk AFTER an erase that was started and did not finish (the owner pressed Stop, the enclosure reset, `wipefs` failed):
 * the erase has removed its partition table, so `matchesIdentity` (serial AND table id) no longer finds it, and without this the
 * owner could not repeat the erase although the message says so. It is recognised again only when ALL of this holds, so that a blank
 * disk which merely looks similar does not qualify:
 *  - the record is the new system's, `kept`, and says an erase was started (`eraseStartedAt`) on a disk named `eraseDriveId`;
 *  - the same serial (non-empty), size, model and drive id (the id carries the WWN when the disk has one) as the record;
 *  - no partition table, no table id, no partitions, and no use at all (nothing mounted, not the system, no lock of any other kind).
 */
export function isEraseInterrupted(
	record: SystemMoveRecord,
	drive: MoveDrive,
): boolean {
	const id = record.source;
	return (
		record.role === "target" &&
		record.state === "kept" &&
		record.eraseStartedAt !== undefined &&
		record.eraseDriveId !== undefined &&
		record.eraseDriveId !== "" &&
		id.serial !== "" &&
		drive.serial === id.serial &&
		drive.id === record.eraseDriveId &&
		drive.sizeBytes === id.sizeBytes &&
		drive.model !== undefined &&
		recordable(drive.model) === recordable(id.model) &&
		(drive.tableId ?? "") === "" &&
		drive.table === null &&
		drive.partitions !== undefined &&
		drive.partitions.length === 0 &&
		drive.use !== undefined &&
		drive.use.length === 0
	);
}

/**
 * The drive that `isEraseInterrupted` recognises, or undefined when none does OR MORE THAN ONE does. Two blank disks of the same vendor, model and
 * size behind a USB bridge that gives them the same serial and no WWN look the same (the id differs only in the suffix of the `/dev` name); the
 * old disk cannot be told from the second one, so neither is taken for it. The owner unplugs the other one.
 */
export function interruptedDrive<T extends MoveDrive>(
	record: SystemMoveRecord,
	drives: readonly T[],
	view: (d: T) => MoveDrive = (d) => d,
): T | undefined {
	const found = drives.filter((d) => isEraseInterrupted(record, view(d)));
	return found.length === 1 ? found[0] : undefined;
}

/** `2026-12-21` (UTC): the date as the sentences name it. */
export const moveDate = (ms: number): string =>
	new Date(ms).toISOString().slice(0, 10);

export interface MoveFacts {
	/** Paths of the old system disk while it is kept as the way back (the move is in trial or finished, not yet erased). */
	keptDisks: string[];
	/** Paths of the disk a move writes to, or that holds a newer copy of the system after the way back. */
	moveTargetDisks: string[];
	moveRecordBroken: boolean;
	keptReason: string;
	moveTargetReason: string;
	/** What `disk.drives` tells the page; null without a record. */
	systemMove: SystemMoveInfo | null;
}

const NONE: MoveFacts = {
	keptDisks: [],
	moveTargetDisks: [],
	moveRecordBroken: false,
	keptReason: "",
	moveTargetReason: "",
	systemMove: null,
};

/**
 * The drives a record names and how they are locked. `now` decides `canErase`: the record is the target's (the system runs from the
 * new disk), `kept`, the keep period is over and the old disk is plugged in.
 */
export function moveFacts(
	record: SystemMoveRecord | null,
	broken: boolean,
	drives: readonly MoveDrive[],
	now: number,
): MoveFacts {
	const unreadable = (): MoveFacts => ({
		...NONE,
		moveRecordBroken: true,
		systemMove: {
			role: null,
			state: null,
			mode: null,
			keepUntil: null,
			oldDriveId: null,
			newDriveId: null,
			canErase: false,
			broken: true,
			method: null,
		},
	});
	if (broken) return unreadable();
	if (record === null) return NONE;
	// A record that names a disk by nothing cannot say which disk it means: as bad as no record.
	if (!identifiable(record.source) || !identifiable(record.target))
		return unreadable();

	// After a started erase the disk has no table any more: it is the old disk again by the stricter blank-disk rule (N1).
	const oldDrive =
		drives.find((d) => matchesIdentity(d, record.source)) ??
		interruptedDrive(record, drives);
	const newDrive = drives.find((d) => matchesIdentity(d, record.target));
	const keptDisks: string[] = [];
	const moveTargetDisks: string[] = [];
	let keptReason = "";
	let moveTargetReason = "";

	if (record.role === "source") {
		if (newDrive) moveTargetDisks.push(newDrive.path);
		moveTargetReason =
			record.state === "way-back"
				? `Holds a newer copy of the system (moved ${moveDate(record.cutoverAt ?? record.startedAt)})`
				: "Being prepared as the new system disk";
	} else if (record.state !== "erased") {
		if (oldDrive) keptDisks.push(oldDrive.path);
		keptReason =
			record.keepUntil === null
				? "The old system disk: the way back while the move is not finished"
				: `The old system disk: the way back until ${moveDate(record.keepUntil)}`;
	}

	const canErase =
		record.role === "target" &&
		record.state === "kept" &&
		record.keepUntil !== null &&
		now >= record.keepUntil &&
		oldDrive !== undefined;
	return {
		keptDisks,
		moveTargetDisks,
		moveRecordBroken: false,
		keptReason,
		moveTargetReason,
		systemMove: {
			role: record.role,
			state: record.state,
			mode: record.mode,
			keepUntil: record.keepUntil,
			oldDriveId: oldDrive?.id ?? null,
			newDriveId: newDrive?.id ?? null,
			canErase,
			broken: false,
			method: record.method ?? null,
		},
	};
}
