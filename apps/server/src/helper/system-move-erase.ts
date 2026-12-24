import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import {
	type Drive,
	type DriveList,
	driveLayoutDigest,
	ERASE_METHOD_TEXT,
	type EraseMethod,
	NeoError,
	SYSTEM_MOVE_RECORD_MAX_BYTES,
	type SystemMoveEraseArgs,
	type SystemMoveErasePlan,
	type SystemMoveEraseProgress,
	type SystemMoveEraseResult,
	type SystemMoveIdentity,
	type SystemMoveRecord,
} from "@neo/shared";
import { redact } from "../jobs/redact.js";
import { type DriveFacts, eligibility } from "./drive-eligibility.js";
import {
	analyse,
	DRIVES_FIXED,
	type DrivesDeps,
	defaultDrivesDeps,
	readHost,
} from "./drives.js";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpContext, OpsModule } from "./ops.js";
import { SYSTEM_MOVE_RECORD } from "./paths.js";
import {
	interruptedDrive,
	type MoveRecordRead,
	matchesIdentity,
	moveDate,
	readMoveRecord,
} from "./system-move.js";

// Erasing the old system disk after a move (install/tools/system-move/, the record /etc/neo/system-move.json). The most destructive thing
// neod does to a disk, so the operation takes nothing on trust and fails closed:
//
//  1. The arguments only name the disk (drive id, serial, table id). The record of the move and the drives are read again, as root.
//  2. The record must be the new system's (role target) in state `kept`, the keep period must be over, and `/` must be on the record's
//     target. The disk must be the record's source by serial AND table id (never the `/dev` name), is not the system, holds nothing
//     neod needs and has nothing mounted; the rule of `eligibility` is applied with only the lock of the old disk itself taken off.
//  3. Methods, strongest first, each only where the drive says it supports it (every program runs in a transient unit with a fixed argv):
//       NVMe: `nvme format --ses=1` (user data erase), `--ses=2` (cryptographic erase), then `nvme sanitize`; a method that would
//       reach other namespaces of the drive than the old disk is not used;
//       SATA: ATA security erase (enhanced if offered) with the temporary password `neod`, unless the drive is frozen;
//       any: `blkdiscard --secure`, `blkdiscard -z`, and last a zero fill with `dd`, in chunks, with the byte count.
//     A method that fails goes to the next one; the one that worked is named in the answer and in the record. No program is told
//     to ignore that the disk is in use, and before each one the helper asks the rule of `eligibility` again.
//  4. `wipefs -a`, the firmware entries named `neod old disk` are deleted, and the record (`erased`, the method) is written LAST: a cut
//     before it leaves a record that still says `kept`, and the operation can run again (the table is gone, so the disk is then known
//     by its serial alone, only for this state).
//
// The temporary ATA password is put into the record BEFORE it is set on the drive (`ataPasswordSet`), so a run that was cut in between
// can take it off again (`hdparm --security-disable neod`) or use it to finish the erase.

/** `/dev/nvme0n1` -> `nvme0n1`, as nvme-cli names a device in its JSON. */
const deviceName = (path: string): string =>
	path.slice(path.lastIndexOf("/") + 1);

const GIB = 2 ** 30;
const ATA_PASSWORD = "neod";
const OLD_DISK_LABEL = "neod old disk";
const HOUR = 60 * 60 * 1000;

export interface EraseBins {
	systemdRun: string;
	nvme: string;
	hdparm: string;
	blkdiscard: string;
	wipefs: string;
	efibootmgr: string;
	dd: string;
	tee: string;
	sync: string;
	mv: string;
}

export const ERASE_BINS: EraseBins = {
	systemdRun: FIXED.systemdRun,
	nvme: "/usr/sbin/nvme",
	hdparm: "/usr/sbin/hdparm",
	blkdiscard: "/usr/sbin/blkdiscard",
	wipefs: "/usr/sbin/wipefs",
	// Debian 13 ships it in /usr/bin (found by the QEMU proof G14: the entry stayed)
	efibootmgr: "/usr/bin/efibootmgr",
	dd: "/usr/bin/dd",
	tee: "/usr/bin/tee",
	sync: "/usr/bin/sync",
	mv: "/usr/bin/mv",
};

export interface ExecCall {
	file: string;
	args: string[];
	timeoutMs: number;
	label: string;
	/** The program's standard output comes back (a read). */
	capture?: boolean;
	/** Text for the program's standard input. */
	stdin?: string;
}

/** What a program answered: the exit code, its standard output (always) and the end of its standard error (when it printed any). */
export interface ExecResult {
	code: number | null;
	stdout: string;
	stderr?: string;
}

export interface EraseDeps {
	bins: EraseBins;
	/** Runs a program outside the helper's sandbox (it has no device nodes) and waits. */
	exec: (call: ExecCall) => Promise<ExecResult>;
	/** The drives and the facts of the rule, read fresh as root. */
	readDrives: () => Promise<{ list: DriveList; facts: DriveFacts }>;
	/** Whether a program is installed (nvme-cli and hdparm are optional parts). */
	exists: (path: string) => Promise<boolean>;
	readRecord: () => Promise<MoveRecordRead>;
	writeRecord: (record: SystemMoveRecord) => Promise<void>;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	/** How much of the disk one `dd` unit writes (a multiple of 1 MiB). */
	chunkBytes: number;
	/** How often and how long `nvme sanitize-log` is asked. */
	sanitizePollMs: number;
	sanitizeMaxMs: number;
}

// ---- pure pieces ----------------------------------------------------------------------------------------------------------------

export interface AtaSecurity {
	supported: boolean;
	enhanced: boolean;
	enabled: boolean;
	locked: boolean;
	frozen: boolean;
}

/** The Security block of `hdparm -I`. Anything missing reads as "no": nothing is assumed supported. */
export function parseHdparm(text: string): AtaSecurity {
	const out: AtaSecurity = {
		supported: false,
		enhanced: false,
		enabled: false,
		locked: false,
		frozen: false,
	};
	const at = text.indexOf("Security:");
	if (at < 0) return out;
	const block = text.slice(at).split(/\r?\n/);
	for (const raw of block.slice(1)) {
		// the block ends at the next unindented heading
		if (raw !== "" && !/^\s/.test(raw)) break;
		const line = raw.trim().replace(/\s+/g, " ");
		if (line === "supported") out.supported = true;
		else if (line === "supported: enhanced erase") out.enhanced = true;
		else if (line === "enabled") out.enabled = true;
		else if (line === "locked") out.locked = true;
		else if (line === "frozen") out.frozen = true;
	}
	return out;
}

export interface NvmeCaps {
	/** Format NVM is supported (OACS bit 1): a user data erase may be asked. */
	format: boolean;
	/** Cryptographic erase is supported by Format (FNA bit 2). */
	crypto: boolean;
	/** Sanitize capabilities (SANICAP bits 0, 1, 2: crypto erase, block erase, overwrite). */
	sanCrypto: boolean;
	sanBlock: boolean;
	sanOverwrite: boolean;
	/** The drive has room for one namespace only (NN = 1), so nothing but the disk that was chosen is on it. */
	oneNamespace: boolean;
	/** A Format, or a secure erase by Format, reaches every namespace of the drive (FNA bits 0 and 1). */
	formatsAll: boolean;
}

export function parseNvmeIdCtrl(text: string): NvmeCaps | null {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof json !== "object" || json === null) return null;
	const num = (key: string): number => {
		const v = (json as Record<string, unknown>)[key];
		return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0;
	};
	const oacs = num("oacs");
	const fna = num("fna");
	const san = num("sanicap");
	return {
		format: (oacs & 0x2) !== 0,
		crypto: (fna & 0x4) !== 0,
		sanCrypto: (san & 0x1) !== 0,
		sanBlock: (san & 0x2) !== 0,
		sanOverwrite: (san & 0x4) !== 0,
		// An answer without NN says nothing: the drive is then taken to hold more.
		oneNamespace: num("nn") === 1,
		formatsAll: (fna & 0x3) !== 0,
	};
}

/**
 * `sstat` of `nvme sanitize-log -o json`: its low three bits say how the sanitize ended (1 completed, 2 running, 3 failed, 4 completed
 * with deallocation of the media: also a success, many SSDs end this way). A sanitize that succeeded must never read as a failure, or
 * the next methods would write over an erased SSD for hours. nvme-cli 2.13 puts the log under the name of the device it was asked for
 * and writes the status as text, `{"nvme0n1":{"sstat":{"status":"(2) Sanitize in Progress."}}}`; a plain number is read as well.
 */
export function sanitizeState(
	text: string,
	device = "",
): "done" | "running" | "failed" | null {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof json !== "object" || json === null) return null;
	const top = json as Record<string, unknown>;
	const entry = top[device];
	const raw =
		typeof entry === "object" && entry !== null
			? (entry as Record<string, unknown>).sstat
			: top.sstat;
	const field =
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>).status
			: raw;
	const sstat =
		typeof field === "number"
			? field
			: typeof field === "string"
				? Number(/^\((\d+)\)/.exec(field)?.[1] ?? Number.NaN)
				: Number.NaN;
	if (!Number.isInteger(sstat)) return null;
	const status = sstat & 7;
	return status === 1 || status === 4
		? "done"
		: status === 2
			? "running"
			: status === 3
				? "failed"
				: null;
}

/** The numbers of the firmware entries labelled exactly `neod old disk` in the output of `efibootmgr`. */
export function oldDiskEntries(text: string): string[] {
	const out: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const m = /^Boot([0-9A-Fa-f]{4})\*?\s+(.*)$/.exec(line);
		if (!m) continue;
		const label = (m[2] ?? "").split("\t")[0]?.trim();
		if (label === OLD_DISK_LABEL) out.push((m[1] ?? "").toUpperCase());
	}
	return out;
}

type Candidate =
	| { method: "nvme-format-user" | "nvme-format-crypto"; ses: 1 | 2 }
	| { method: "nvme-sanitize"; sanact: 2 | 3 | 4 }
	| {
			method: "ata-secure-erase" | "ata-secure-erase-enhanced";
			/** The drive already has our password (a run was cut). */
			passwordSet: boolean;
	  }
	| { method: "blkdiscard-secure" | "blkdiscard-zero" | "zero-fill" };

interface Plan {
	candidates: Candidate[];
	/** Why a stronger method is not on the list. */
	notes: string[];
}

const FROZEN_NOTE =
	"the drive was frozen; a suspend/resume or a cold plug can unfreeze it";

const sentence = (text: string): string =>
	text === "" ? "" : `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

export const planText = (plan: Pick<Plan, "notes">): string =>
	plan.notes.map(sentence).join(" ").slice(0, 400);

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/g;

/**
 * What a failed program said, for the job: `exit 1: <last line of its error output>`, one line, at most 110 characters. The line goes
 * through the secret redaction and the temporary ATA password is taken out of it (the word is fixed and not secret, but it is
 * never shown). Only the LAST line: the beginning of such output is usage text and device names.
 */
export function failureOf(out: ExecResult): string {
	const lastLine = (text: string | undefined): string =>
		(text ?? "")
			.split(/\r?\n/)
			.map((l) => l.replace(CONTROL, " ").trim())
			.filter((l) => l !== "")
			.pop() ?? "";
	const line = redact(lastLine(out.stderr) || lastLine(out.stdout))
		.replace(/\bneod\b/gi, "[redacted]")
		.slice(0, 90);
	const code = out.code === null ? "no exit code" : `exit ${out.code}`;
	return line === "" ? code : `${code}: ${line}`;
}

// ---- the module -----------------------------------------------------------------------------------------------------------------

interface Found {
	record: SystemMoveRecord;
	drive: Drive;
	list: DriveList;
	facts: DriveFacts;
	/**
	 * The partition table of the disk may be gone already: a repeated run on a disk that was erased before, or a run that has started
	 * its first destructive program. `pin` then no longer asks for the table id (it would never match again).
	 */
	wiping: boolean;
}

export function createSystemMoveEraseModule(deps: EraseDeps): OpsModule & {
	ops: Pick<Handlers, "system-move.erase-plan" | "system-move.erase-old">;
} {
	let running = false;

	/** The refusals. Everything is read again here; nothing of an earlier answer or of the page is trusted but the disk's name. */
	async function check(args: SystemMoveEraseArgs): Promise<Found> {
		const { record, broken } = await deps.readRecord();
		if (broken)
			throw new NeoError(
				"CONFLICT",
				"The record of the system move cannot be read (/etc/neo/system-move.json)",
			);
		if (record === null)
			throw new NeoError("CONFLICT", "No system move is recorded on this host");
		if (record.role !== "target")
			throw new NeoError(
				"CONFLICT",
				"This host still runs from the old system disk",
			);
		if (record.state === "erased")
			throw new NeoError("CONFLICT", "The old system disk was erased already");
		if (record.state !== "kept")
			throw new NeoError(
				"CONFLICT",
				"The move is not finished: the old disk is the way back",
			);
		if (record.keepUntil === null || deps.now() < record.keepUntil)
			throw new NeoError(
				"CONFLICT",
				`The old system disk is the way back until ${record.keepUntil === null ? "the move is finished" : moveDate(record.keepUntil)}`,
			);

		const { list, facts } = await deps.readDrives();
		const drive = list.drives.find((d) => d.id === args.driveId);
		if (!drive)
			throw new NeoError(
				"NOT_FOUND",
				"That drive is not there any more. Look at the list again.",
			);
		const id: SystemMoveIdentity = record.source;
		// The identity: serial AND table id, with the record, with what the caller named and with the disk as it is now.
		const serialOk =
			id.serial !== "" &&
			drive.serial === id.serial &&
			args.serial === id.serial;
		const tableOk = matchesIdentity(drive, id) && args.tableId === id.tableId;
		// A run that was stopped or cut after it destroyed the table: no table any more. It counts as the old disk only by the strict rule
		// of `isEraseInterrupted` (the record says an erase was started, same serial, size, model and drive id, no table, no partitions,
		// no use of any kind); a blank disk that merely looks similar does not. The caller names an empty table id.
		// Only when exactly one drive qualifies: two identical blank disks behind a USB bridge without a WWN cannot be told apart.
		const withoutOldSystem = (d: (typeof list.drives)[number]) => ({
			...d,
			use: d.use.filter((u) => u !== "old-system"),
		});
		const tableGone =
			args.tableId === "" &&
			interruptedDrive(record, list.drives, withoutOldSystem)?.path ===
				drive.path;
		if (!serialOk || !(tableOk || tableGone))
			throw new NeoError(
				"CONFLICT",
				"That is not the old system disk of the move",
			);

		// `/` must be on the record's target: the system runs from the new disk.
		const target = list.drives.find((d) => matchesIdentity(d, record.target));
		if (!target || !facts.systemDisks.includes(target.path))
			throw new NeoError(
				"CONFLICT",
				"This host does not run from the new system disk",
			);
		if (
			facts.systemDisks.includes(drive.path) ||
			drive.use.includes("system") ||
			drive.path === target.path
		)
			throw new NeoError(
				"CONFLICT",
				"This host runs from that disk. It cannot be erased.",
			);

		const verdict = freeToErase(drive, facts);
		if (!verdict.changeable)
			throw new NeoError(
				"CONFLICT",
				verdict.lockedReason ?? "This drive cannot be changed",
			);
		return { record, drive, list, facts, wiping: !tableOk && tableGone };
	}

	/**
	 * The rule of the page, with only the lock of the old disk itself taken off: nothing mounted, no swap, no LVM/RAID/LUKS, not
	 * neod's data, not the machines' pool.
	 */
	const freeToErase = (drive: Drive, facts: DriveFacts) =>
		eligibility(
			{ ...drive, use: drive.use.filter((u) => u !== "old-system") },
			{ ...facts, keptDisks: [], keptReason: "" },
		);

	/** Why the first program of the method that is being tried failed (exit code and the last line it printed); empty while none did. */
	let firstFailure = "";

	/**
	 * PRIVATE to this module's reads and the record: a program that does NOT touch the old disk (the plan's reads, `efibootmgr`).
	 * Everything that works on the disk goes through `runOn`, which asks for the disk first. A test lists the calls.
	 */
	async function run(
		call: Omit<ExecCall, "capture">,
		capture = false,
	): Promise<ExecResult> {
		const out = await deps.exec({
			...call,
			...(capture ? { capture: true } : {}),
		});
		if (out.code !== 0 && firstFailure === "") firstFailure = failureOf(out);
		return out;
	}

	/**
	 * The disk behind `found.drive.path` is still the one that was checked: same serial, model, bus and size, and still free by the
	 * whole rule of the page (not the system, nothing mounted, no swap, LVM, RAID or open volume: `dd`, `hdparm` and `nvme sanitize`
	 * do not refuse a disk in use themselves). Asked from lsblk again, as root, right before EVERY program that touches the disk and before every chunk of the zero
	 * fill, because the run lasts hours and the kernel may hand the name `/dev/sdb` to another drive meanwhile (a USB enclosure that
	 * resets, a backup disk plugged in). Anything else stops the whole run: the next method is not tried on a name that might be
	 * another disk. A drive that cannot be read fails closed.
	 *
	 * Why this and not one open file descriptor: the programs run in transient units outside the helper's sandbox (it has no device
	 * nodes), so the helper cannot hold a descriptor; one `dd` for the whole disk would hold one but loses the exact byte count and the
	 * progress, and the firmware tools take a path anyway. Inside one program the open descriptor follows the device, not the name,
	 * so the only gap left is between this check and the program's `open`, a few milliseconds instead of hours.
	 */
	async function pin(found: Found): Promise<void> {
		const gone = (why: string): NeoError =>
			new NeoError(
				"CONFLICT",
				`The drive at ${found.drive.path} is not the old system disk any more (${why}). The erase was stopped and nothing more was written. Look at the drive list and run it again.`,
			);
		let now: { list: DriveList; facts: DriveFacts };
		try {
			now = await deps.readDrives();
		} catch {
			throw gone("the drives could not be read");
		}
		const d = now.list.drives.find((x) => x.path === found.drive.path);
		if (!d) throw gone("it is gone");
		if (d.serial !== found.drive.serial || (d.serial ?? "") === "")
			throw gone("its serial number is another one");
		if (d.sizeBytes !== found.drive.sizeBytes)
			throw gone("its size is another one");
		if (d.model !== found.drive.model || d.bus !== found.drive.bus)
			throw gone("its model is another one");
		// The id carries the WWN: a USB bridge that reports one invented serial for every disk of a model is told apart by it.
		if (d.id !== found.drive.id) throw gone("its identity is another one");
		// While the disk still has the table it had when it was checked, that table must still be there: the first destructive
		// program removes it, after that (`wiping`) its absence is expected and the other facts decide.
		if (
			!found.wiping &&
			(found.drive.tableId ?? "") !== "" &&
			(d.tableId ?? "") !== found.drive.tableId
		)
			throw gone("its partition table is another one");
		if (
			d.partitions.some((p) => p.mountpoints.length > 0) ||
			!freeToErase(d, now.facts).changeable
		)
			throw gone("it is in use now");
	}

	/**
	 * A program that works on the disk: the disk is checked right before it runs. `destroys`: the program may remove the partition
	 * table (every erase method and `wipefs`; not the ATA set-password or a read), so later checks no longer ask for it.
	 */
	async function runOn(
		found: Found,
		call: Omit<ExecCall, "capture">,
		capture = false,
		destroys = false,
	): Promise<ExecResult> {
		await pin(found);
		if (destroys) found.wiping = true;
		return run(call, capture);
	}

	/** What the drive says it can do, as a list of methods to try. Reads only. */
	async function plan(found: Found): Promise<Plan> {
		const { drive, record } = found;
		const candidates: Candidate[] = [];
		const notes: string[] = [];
		if (drive.bus === "nvme") {
			const installed = await deps.exists(deps.bins.nvme);
			const out = installed
				? await run(
						{
							file: deps.bins.nvme,
							args: ["id-ctrl", drive.path, "--output-format=json"],
							timeoutMs: 30_000,
							label: "nvme id-ctrl",
						},
						true,
					)
				: { code: null, stdout: "" };
			if (!installed)
				notes.push(
					"the nvme-cli package is not installed, so no firmware erase was tried",
				);
			const caps = out.code === 0 ? parseNvmeIdCtrl(out.stdout) : null;
			if (caps) {
				// A Format reaches one namespace unless the drive says all; a sanitize always reaches the whole drive. What lies in
				// another namespace is another disk to this host, and nothing checked it.
				const formatOk = caps.format && (caps.oneNamespace || !caps.formatsAll);
				const sanact = caps.sanBlock
					? 2
					: caps.sanCrypto
						? 4
						: caps.sanOverwrite
							? 3
							: null;
				if (formatOk) candidates.push({ method: "nvme-format-user", ses: 1 });
				if (formatOk && caps.crypto)
					candidates.push({ method: "nvme-format-crypto", ses: 2 });
				if (sanact !== null && caps.oneNamespace)
					candidates.push({ method: "nvme-sanitize", sanact });
				if (
					(caps.format && !formatOk) ||
					(sanact !== null && !caps.oneNamespace)
				)
					notes.push(
						"the drive can hold more than one namespace, so a firmware erase that would reach all of them is not used",
					);
				else if (candidates.length === 0)
					notes.push("the drive offers no firmware erase");
			} else if (installed) {
				notes.push("the drive did not tell what erase it supports");
			}
		} else if (drive.bus === "sata") {
			const installed = await deps.exists(deps.bins.hdparm);
			const out = installed
				? await run(
						{
							file: deps.bins.hdparm,
							args: ["-I", drive.path],
							timeoutMs: 30_000,
							label: "hdparm -I",
						},
						true,
					)
				: { code: null, stdout: "" };
			if (!installed) {
				notes.push(
					"the hdparm package is not installed, so no firmware erase was tried",
				);
			} else if (out.code !== 0) {
				notes.push("the drive did not tell what erase it supports");
			} else {
				const sec = parseHdparm(out.stdout);
				const ours = record.ataPasswordSet === ATA_PASSWORD;
				if (!sec.supported) notes.push("the drive offers no firmware erase");
				else if (sec.frozen) notes.push(FROZEN_NOTE);
				else if (sec.enabled && !ours)
					notes.push(
						"the drive has a password that neod did not set, so the firmware erase was skipped",
					);
				else
					candidates.push({
						method: sec.enhanced
							? "ata-secure-erase-enhanced"
							: "ata-secure-erase",
						passwordSet: sec.enabled && ours,
					});
			}
		}
		candidates.push({ method: "blkdiscard-secure" });
		candidates.push({ method: "blkdiscard-zero" });
		candidates.push({ method: "zero-fill" });
		return { candidates, notes };
	}

	const methodsOf = (p: Plan): EraseMethod[] =>
		p.candidates.map((c) => c.method);

	// ---- the steps ----------------------------------------------------------------------------------------------------------

	async function nvmeFormat(found: Found, ses: 1 | 2): Promise<boolean> {
		const path = found.drive.path;
		const out = await runOn(
			found,
			{
				file: deps.bins.nvme,
				// No --force: nvme-cli 2.13 then opens the disk for itself alone (a disk in use is refused) and waits 10 seconds,
				// with no question to answer. With it, both the refusal and the wait are gone.
				args: ["format", path, `--ses=${ses}`],
				timeoutMs: 2 * HOUR,
				label: "nvme format",
			},
			false,
			true,
		);
		return out.code === 0;
	}

	async function nvmeSanitize(
		found: Found,
		sanact: number,
		signal: AbortSignal | undefined,
	): Promise<boolean> {
		const path = found.drive.path;
		const start = await runOn(
			found,
			{
				file: deps.bins.nvme,
				// nvme-cli 2.13 has no --force here (an unknown option ends it before it starts), asks nothing, and does not open the
				// disk for itself alone: the check right before it (`pin`) is what keeps a disk in use out.
				args: ["sanitize", path, `--sanact=${sanact}`],
				timeoutMs: 10 * 60_000,
				label: "nvme sanitize",
			},
			false,
			true,
		);
		if (start.code !== 0) return false;
		const began = deps.now();
		let unreadable = 0;
		while (deps.now() - began < deps.sanitizeMaxMs) {
			// The owner's Stop is honoured between two polls; the drive goes on sanitizing by itself, which is said.
			if (signal?.aborted)
				throw new NeoError(
					"CONFLICT",
					"The erase was stopped. The drive may still be sanitizing on its own; run it again when that is over.",
				);
			// The name may have gone to another drive during the hours of a sanitize: its log would say nothing about ours.
			const log = await runOn(
				found,
				{
					file: deps.bins.nvme,
					args: ["sanitize-log", path, "--output-format=json"],
					timeoutMs: 30_000,
					label: "nvme sanitize-log",
				},
				true,
			);
			const state =
				log.code === 0 ? sanitizeState(log.stdout, deviceName(path)) : null;
			if (state === "done") return true;
			if (state === "failed") return false;
			if (state === null) {
				unreadable += 1;
				if (unreadable >= 3) return false;
			} else unreadable = 0;
			await deps.sleep(deps.sanitizePollMs);
		}
		return false;
	}

	/** A firmware erase of a SATA drive. The password goes into the record first; it is taken off again when the erase did not happen. */
	async function ataErase(
		found: Found,
		enhanced: boolean,
		passwordSet: boolean,
	): Promise<boolean> {
		const path = found.drive.path;
		const hd = (
			args: string[],
			label: string,
			timeoutMs: number,
			destroys = false,
		) =>
			runOn(
				found,
				{ file: deps.bins.hdparm, args, timeoutMs, label },
				false,
				destroys,
			);
		if (!passwordSet) {
			// Before the set: a cut right after it leaves the word in the record, and the next run can use it or take it off.
			await deps.writeRecord({ ...found.record, ataPasswordSet: ATA_PASSWORD });
			const set = await hd(
				["--user-master", "u", "--security-set-pass", ATA_PASSWORD, path],
				"hdparm security-set-pass",
				60_000,
			);
			if (set.code !== 0) {
				await forgetPassword(found);
				return false;
			}
		}
		const erase = await hd(
			[
				"--user-master",
				"u",
				enhanced ? "--security-erase-enhanced" : "--security-erase",
				ATA_PASSWORD,
				path,
			],
			"hdparm security-erase",
			12 * HOUR,
			true,
		);
		if (erase.code === 0) return true;
		await forgetPassword(found);
		return false;
	}

	/** Takes the temporary password off the drive and out of the record. The record keeps it when the drive could not be unlocked. */
	async function forgetPassword(found: Found): Promise<void> {
		const off = await runOn(found, {
			file: deps.bins.hdparm,
			args: [
				"--user-master",
				"u",
				"--security-disable",
				ATA_PASSWORD,
				found.drive.path,
			],
			timeoutMs: 60_000,
			label: "hdparm security-disable",
		});
		// Exit 0: disabled. Otherwise nothing was set (or the drive refuses): only a drive that is surely free of it loses the word.
		if (off.code === 0 || (await ataPasswordGone(found)))
			await deps.writeRecord(withoutPassword(found.record));
	}

	async function ataPasswordGone(found: Found): Promise<boolean> {
		const out = await runOn(
			found,
			{
				file: deps.bins.hdparm,
				args: ["-I", found.drive.path],
				timeoutMs: 30_000,
				label: "hdparm -I",
			},
			true,
		);
		return out.code === 0 && !parseHdparm(out.stdout).enabled;
	}

	const withoutPassword = (record: SystemMoveRecord): SystemMoveRecord => {
		const { ataPasswordSet: _gone, ...rest } = record;
		return rest;
	};

	// Neither blkdiscard nor wipefs is ever forced: without --force both open the disk for themselves only, so a disk
	// that something still holds (a mount, swap, LVM, LUKS) is refused by the kernel.
	async function discard(
		found: Found,
		mode: "--secure" | "-z",
	): Promise<boolean> {
		const out = await runOn(
			found,
			{
				file: deps.bins.blkdiscard,
				args: [mode, found.drive.path],
				timeoutMs: 8 * HOUR,
				label: "blkdiscard",
			},
			false,
			true,
		);
		return out.code === 0;
	}

	const gibText = (bytes: number): string =>
		`${Math.round((bytes / GIB) * 10) / 10} GiB`;

	/** Zeros over the whole disk, one chunk per unit, so that the byte count is exact and the owner sees how far it is. */
	async function zeroFill(
		found: Found,
		size: number,
		report: (bytes: number) => void,
		signal: AbortSignal | undefined,
	): Promise<boolean> {
		const path = found.drive.path;
		let done = 0;
		while (done < size) {
			if (signal?.aborted)
				throw new NeoError(
					"CONFLICT",
					`The erase was stopped after ${gibText(done)} of zeros. Run it again.`,
				);
			const count = Math.min(deps.chunkBytes, size - done);
			// Every chunk is its own program, so the disk is asked for again before each one (see `pin`).
			let out: ExecResult;
			try {
				out = await runOn(
					found,
					{
						file: deps.bins.dd,
						args: [
							"if=/dev/zero",
							`of=${path}`,
							"bs=1M",
							"oflag=direct,seek_bytes",
							"iflag=count_bytes",
							"conv=fsync",
							"status=none",
							`seek=${done}`,
							`count=${count}`,
						],
						timeoutMs: 2 * HOUR,
						label: "dd",
					},
					false,
					true,
				);
			} catch (e) {
				// The disk was swapped (or went away) part-way: say how far the zeros had come on the disk that was checked.
				if (e instanceof NeoError && done > 0)
					throw new NeoError(
						e.code,
						`${e.message} ${gibText(done)} of zeros had been written to the old disk before.`,
					);
				throw e;
			}
			// dd writes exactly `count` bytes or fails: a short write or a full device is a non-zero exit.
			if (out.code !== 0) return false;
			done += count;
			report(done);
		}
		return size > 0;
	}

	async function deleteOldEntries(): Promise<string | null> {
		const list = await run(
			{
				file: deps.bins.efibootmgr,
				args: [],
				timeoutMs: 30_000,
				label: "efibootmgr",
			},
			true,
		);
		if (list.code !== 0)
			return "the firmware entries could not be read: an entry 'neod old disk' may be left";
		for (const n of oldDiskEntries(list.stdout)) {
			const del = await run({
				file: deps.bins.efibootmgr,
				args: ["-b", n, "-B"],
				timeoutMs: 30_000,
				label: "efibootmgr delete",
			});
			if (del.code !== 0)
				return `the firmware entry Boot${n} could not be deleted`;
		}
		return null;
	}

	// ---- the operations -----------------------------------------------------------------------------------------------------

	function exclusive<T>(fn: () => Promise<T>): Promise<T> {
		if (running)
			throw new NeoError(
				"CONFLICT",
				"The old system disk is being erased already",
			);
		running = true;
		return fn().finally(() => {
			running = false;
		});
	}

	return {
		ops: {
			async "system-move.erase-plan"(args): Promise<SystemMoveErasePlan> {
				const found = await check(args);
				const p = await plan(found);
				return { methods: methodsOf(p), note: planText(p) };
			},

			async "system-move.erase-old"(
				args,
				ctx?: OpContext,
			): Promise<SystemMoveEraseResult> {
				return exclusive(async () => {
					const found = await check(args);
					const size = found.drive.sizeBytes;
					const report = (step: string, bytes = 0): void =>
						ctx?.progress?.({
							step,
							bytes: Math.min(bytes, size),
							total: size,
						} satisfies SystemMoveEraseProgress);
					const p = await plan(found);
					const failed: string[] = [];

					// The disk is read once more right before the first destructive call: the same disk, still free.
					const before = driveLayoutDigest(found.drive);
					const again = await check(args);
					if (driveLayoutDigest(again.drive) !== before)
						throw new NeoError(
							"CONFLICT",
							"The drive changed while neod was getting ready. Look at it again.",
						);

					// Right before the first destructive call, and kept: the move record says an erase was started on this disk. The erase
					// removes the partition table, and from then on this note (with serial, size, model and drive id) is what lets neod
					// know the disk again, so that a stopped or failed erase can be repeated from the page.
					if (
						found.record.eraseStartedAt === undefined ||
						found.record.eraseDriveId !== found.drive.id
					) {
						const started: SystemMoveRecord = {
							...found.record,
							eraseStartedAt: found.record.eraseStartedAt ?? deps.now(),
							eraseDriveId: found.drive.id,
						};
						await deps.writeRecord(started);
						found.record = started;
					}

					let used: EraseMethod | null = null;
					for (const c of p.candidates) {
						if (ctx?.signal.aborted)
							throw new NeoError(
								"CONFLICT",
								"The erase was stopped. Run it again.",
							);
						report(`Trying: ${ERASE_METHOD_TEXT[c.method]}`);
						firstFailure = "";
						let ok = false;
						switch (c.method) {
							case "nvme-format-user":
							case "nvme-format-crypto":
								ok = await nvmeFormat(found, c.ses);
								break;
							case "nvme-sanitize":
								ok = await nvmeSanitize(found, c.sanact, ctx?.signal);
								break;
							case "ata-secure-erase":
							case "ata-secure-erase-enhanced":
								ok = await ataErase(
									found,
									c.method === "ata-secure-erase-enhanced",
									c.passwordSet,
								);
								break;
							case "blkdiscard-secure":
								ok = await discard(found, "--secure");
								break;
							case "blkdiscard-zero":
								ok = await discard(found, "-z");
								break;
							case "zero-fill":
								ok = await zeroFill(
									found,
									size,
									(bytes) => report("Writing zeros", bytes),
									ctx?.signal,
								);
								break;
						}
						if (ok) {
							used = c.method;
							break;
						}
						// What the program said (exit code and its last line, redacted) goes to the job: the first real run must be readable.
						const why = firstFailure === "" ? "" : ` (${firstFailure})`;
						failed.push(`${ERASE_METHOD_TEXT[c.method]}${why}`);
					}
					if (used === null)
						throw new NeoError(
							"UNAVAILABLE",
							`The old system disk could not be erased by any method: ${failed.join("; ")}. The erase can be run again from the page.`.slice(
								0,
								900,
							),
						);

					report("Clearing the signatures", size);
					firstFailure = "";
					const wipe = await runOn(
						found,
						{
							file: deps.bins.wipefs,
							args: ["-a", found.drive.path],
							timeoutMs: 120_000,
							label: "wipefs",
						},
						false,
						true,
					);
					if (wipe.code !== 0)
						throw new NeoError(
							"UNAVAILABLE",
							`The disk was erased but its signatures could not be cleared${firstFailure === "" ? "" : ` (${firstFailure})`}. Run it again.`,
						);
					const entryProblem = await deleteOldEntries();

					// Last: a cut before this line leaves `kept`, and the run can be repeated.
					const latest = (await deps.readRecord()).record ?? found.record;
					await deps.writeRecord({
						...withoutPassword(latest),
						role: "target",
						state: "erased",
						erasedAt: deps.now(),
						method: used,
					});

					const notes = [...p.notes];
					if (failed.length > 0)
						notes.push(`tried before without success: ${failed.join("; ")}`);
					if (entryProblem) notes.push(entryProblem);
					return {
						ok: true,
						method: used,
						note: `Erased with ${ERASE_METHOD_TEXT[used]}. ${notes.map(sentence).join(" ")}`
							.trim()
							.slice(0, 400),
					};
				});
			},
		},
		unitNames: [],
	};
}

// ---- the real thing -----------------------------------------------------------------------------------------------------------

/** The text the writer of the shell tool makes: one key per line, the identities on one line each (`move_record_write`). */
export function recordText(record: SystemMoveRecord): string {
	const ident = (i: SystemMoveIdentity): string =>
		`{ "path": ${JSON.stringify(i.path)}, "serial": ${JSON.stringify(i.serial)}, "model": ${JSON.stringify(i.model)}, "tableId": ${JSON.stringify(i.tableId)}, "sizeBytes": ${i.sizeBytes}, "partUuids": [${i.partUuids.map((u) => JSON.stringify(u)).join(", ")}] }`;
	const extra: string[] = [];
	if (record.eraseStartedAt !== undefined)
		extra.push(`  "eraseStartedAt": ${record.eraseStartedAt}`);
	if (record.eraseDriveId !== undefined)
		extra.push(`  "eraseDriveId": ${JSON.stringify(record.eraseDriveId)}`);
	if (record.erasedAt !== undefined)
		extra.push(`  "erasedAt": ${record.erasedAt}`);
	if (record.method !== undefined)
		extra.push(`  "method": ${JSON.stringify(record.method)}`);
	if (record.ataPasswordSet !== undefined)
		extra.push(`  "ataPasswordSet": ${JSON.stringify(record.ataPasswordSet)}`);
	const lines = [
		"{",
		`  "version": 1,`,
		`  "role": ${JSON.stringify(record.role)},`,
		`  "state": ${JSON.stringify(record.state)},`,
		`  "mode": ${JSON.stringify(record.mode)},`,
		`  "startedAt": ${record.startedAt},`,
		`  "cutoverAt": ${record.cutoverAt ?? "null"},`,
		`  "finishedAt": ${record.finishedAt ?? "null"},`,
		`  "keepUntil": ${record.keepUntil ?? "null"},`,
		`  "source": ${ident(record.source)},`,
		`  "target": ${ident(record.target)}${extra.length > 0 ? "," : ""}`,
	];
	return `${[...lines, extra.join(",\n"), "}"].filter((l) => l !== "").join("\n")}\n`;
}

/**
 * Writes the record the way the shell tool does: a `.new` file, synced, renamed over the record, synced; 0644 (the unit's umask).
 * The helper's own sandbox cannot write /etc/neo (ProtectSystem=strict, and it must not get that path), so each step is a transient
 * unit: `tee` with the text on its standard input, `sync`, `mv`, `sync`.
 */
export async function writeMoveRecordVia(
	exec: EraseDeps["exec"],
	bins: EraseBins,
	path: string,
	record: SystemMoveRecord,
): Promise<void> {
	const text = recordText(record);
	if (Buffer.byteLength(text) > SYSTEM_MOVE_RECORD_MAX_BYTES)
		throw new NeoError("INTERNAL", "The move record would be too large");
	const steps: ExecCall[] = [
		{
			file: bins.tee,
			args: [`${path}.new`],
			stdin: text,
			timeoutMs: 30_000,
			label: "tee record",
		},
		{ file: bins.sync, args: [], timeoutMs: 60_000, label: "sync" },
		{
			file: bins.mv,
			args: ["-f", `${path}.new`, path],
			timeoutMs: 30_000,
			label: "mv record",
		},
		{ file: bins.sync, args: [], timeoutMs: 60_000, label: "sync" },
	];
	for (const step of steps) {
		const out = await exec(step);
		if (out.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				"The record of the system move could not be written",
			);
	}
}

export function defaultEraseDeps(
	drives: DrivesDeps = defaultDrivesDeps(),
): EraseDeps {
	const bins = ERASE_BINS;
	let seq = 0;
	const epoch = Date.now().toString(36);
	const exec: EraseDeps["exec"] = async (call) => {
		seq += 1;
		const hash = createHash("sha256")
			.update(call.label)
			.digest("hex")
			.slice(0, 10);
		const name = `neo-erase-${hash}-${epoch}-${seq}`;
		const props = [
			"NoNewPrivileges=yes",
			"PrivateNetwork=yes",
			"ProtectHome=yes",
			"PrivateTmp=yes",
			`RuntimeMaxSec=${Math.ceil(call.timeoutMs / 1000)}`,
			...(call.stdin === undefined
				? []
				: [
						"StandardInput=data",
						`StandardInputData=${Buffer.from(call.stdin, "utf8").toString("base64")}`,
					]),
		];
		const out = await runChild({
			file: bins.systemdRun,
			args: [
				"--no-ask-password",
				"--quiet",
				// --pipe brings the program's output back (a failed erase must say why); --wait only where input comes from the data property
				call.capture || call.stdin === undefined ? "--pipe" : "--wait",
				"--collect",
				`--unit=${name}`,
				"--description=neod erase of the old system disk",
				...props.map((p) => `--property=${p}`),
				"--",
				call.file,
				...call.args,
			],
			timeoutMs: call.timeoutMs + 10_000,
			maxOutputBytes: 256 * 1024,
			// The start of the error output: kept for the line that goes into the job (see `failureOf`), never returned as it is.
			stderrBytes: 8 * 1024,
			label: call.label,
		});
		return out;
	};
	const outside: RunChild = async (call) => {
		if (call.file !== DRIVES_FIXED.lsblk && call.file !== DRIVES_FIXED.pvs)
			throw new NeoError("INTERNAL", "That program may not run here");
		return exec({
			file: call.file,
			args: call.args,
			timeoutMs: call.timeoutMs,
			label: call.label,
			capture: true,
		});
	};
	return {
		bins,
		exec,
		readDrives: async () =>
			analyse(await readHost({ ...drives, run: outside })),
		exists: async (path) => {
			try {
				await access(path, constants.X_OK);
				return true;
			} catch {
				return false;
			}
		},
		readRecord: () => readMoveRecord(),
		writeRecord: (record) =>
			writeMoveRecordVia(exec, bins, SYSTEM_MOVE_RECORD, record),
		now: Date.now,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		chunkBytes: 4 * GIB,
		sanitizePollMs: 10_000,
		sanitizeMaxMs: 6 * HOUR,
	};
}

export const defaultSystemMoveEraseModule = (): ReturnType<
	typeof createSystemMoveEraseModule
> => createSystemMoveEraseModule(defaultEraseDeps());
