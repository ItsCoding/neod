import { createHash } from "node:crypto";
import {
	assertDefinitionDisksSelfContained,
	auditAgentDomain,
	type FirmwareElsewhere,
	firmwareElsewhere,
	type HelperClient,
	hardDiskVolumes,
	parseDomainXml,
	type VmDriver,
} from "@neo/host";
import {
	type BoxId,
	FIRMWARE_CHANGED,
	type FirmwareFile,
	type FirmwareFingerprint,
	type HelperArgs,
	type MachineDetail,
	NeoError,
	type VmPoolName,
} from "@neo/shared";
import { isStagedNvram, NEW_SUFFIX } from "../helper/firmware.js";
import { fingerprintAfter, fingerprintOf } from "../jobs/firmware-pending.js";
import {
	AWAY_WAIT,
	type AwayWait,
	goneIsDone,
	whileAway,
} from "../jobs/kinds/on-box.js";
import { volumePicture, volumeSeen } from "../jobs/leftovers.js";
import { keepFirmware, keptText } from "./firmware-kept.js";
import { MOVED_TO, saidElsewhere } from "./move-firmware.js";
import { type FirstBox, sayCopy, sayOriginal, whatOf } from "./move-says.js";
import type { FirmwareKind, OriginalRow, OriginalStore } from "./originals.js";

// The pieces of moving a machine that more than one caller needs: the job that moves it, the one that goes back, the recovery after a
// killed panel, and the deletion of the original. Every decision here is taken by what the boxes say (is the machine defined there, does
// the volume exist, does a machine hold it), never by a flag that was set after a call returned: an answer can be lost with the call done.

/** One box of a move: its VM driver, its helper (UEFI variables and TPM state) and its name for the owner. */
export interface MoveSide {
	box: BoxId;
	vm: VmDriver;
	helper: HelperClient;
	label: string;
}

export interface MoveEnv {
	originals: OriginalStore;
	from: MoveSide;
	to: MoveSide;
	/** How long a call to a box that is away waits for it to come back (box 1 never goes away). */
	awayWait?: AwayWait;
	log(line: string): void;
	/** The owner said a box is gone for good: the last list that box gave no longer holds the name of the machine (see `move-settle.ts`). */
	forgetKnown?(box: BoxId, machine: { name: string; uuid: string }): () => void;
	/** Waiting between two looks at a machine that shuts down (a seam for tests). */
	sleep?: (ms: number) => Promise<void>;
	/** Another value than `NEOD_ENDS_SUCH_A_MOVE` (tests: both are covered). */
	endsSuchAMove?: boolean;
}

/** Runs `fn` against a side, waiting for a box that is away to come back for a while; box 1 is called directly. */
export function onSide<T>(
	env: Pick<MoveEnv, "awayWait">,
	side: Pick<MoveSide, "box">,
	fn: () => Promise<T>,
): Promise<T> {
	return side.box === "local" ? fn() : whileAway(fn, env.awayWait);
}

/** The same boxes, asked once: a box that is away is thrown at once. */
const noWait = (env: MoveEnv): MoveEnv => ({
	...env,
	awayWait: { ...(env.awayWait ?? AWAY_WAIT), maxMs: 0 },
});

export const SHUTDOWN_WAIT_MS = 3 * 60_000;

/** How long a box may take to say that what was written is on its disks: 2 minutes and the bytes at 10 MiB/s (a slow disk too). */
export const flushWaitMs = (bytes: number): number =>
	Math.min(
		6 * 3_600_000,
		2 * 60_000 + Math.ceil(bytes / (10 * 2 ** 20)) * 1000,
	);

/**
 * Before the original is retired, both boxes say that what the move wrote is on their disks (`flushPool`: the copy on the target, the
 * original's last writes on the first box). Only the file system of the machine storage is flushed: the staged UEFI/TPM files are on it
 * unless the storage has a disk of its own, and the renames of the commit come later. They need no flush, because the original's own files
 * are never touched: `finishMove` stages them again when a power cut took them. A box that reports an error, or does not confirm in
 * time, fails the move before the retire: the original stays and starts again. The panel waits one minute longer than the box (a
 * connection that hangs is not waited for either).
 */
export async function flushBoth(
	env: Pick<MoveEnv, "from" | "to">,
	bytes: number,
	/** A shorter wait (tests). */
	waitOverrideMs?: number,
	/** Where the disks of the original lie. */
	fromPools: VmPoolName[] = ["neo-vms"],
): Promise<void> {
	const waitMs = waitOverrideMs ?? flushWaitMs(bytes);
	const minutes = Math.max(1, Math.round(waitMs / 60_000));
	const sides = [
		{ side: env.to, pool: MOVED_TO as VmPoolName },
		...fromPools.map((pool) => ({ side: env.from, pool })),
	];
	for (const { side, pool } of sides) {
		const late = () =>
			new NeoError(
				"UNAVAILABLE",
				`${side.label} did not confirm within ${minutes} minute${minutes === 1 ? "" : "s"} that the disks are written, so the machine stays where it is`,
			);
		let timer: NodeJS.Timeout | undefined;
		const deadline = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(late()),
				waitMs + Math.min(60_000, waitMs),
			);
			timer.unref?.();
		});
		const flush = side.vm.flushPool(pool, { waitMs });
		flush.catch(() => {});
		try {
			await Promise.race([flush, deadline]);
		} catch (error) {
			const why = error instanceof Error ? error.message : "?";
			throw new NeoError(
				"UNAVAILABLE",
				/did not confirm/.test(why) && error instanceof NeoError
					? `${side.label} did not confirm within ${minutes} minute${minutes === 1 ? "" : "s"} that the disks are written, so the machine stays where it is`
					: `${side.label} could not confirm that the disks are written (${why.slice(0, 200)}), so the machine stays where it is`,
			);
		} finally {
			clearTimeout(timer);
		}
	}
}

const sleepOf = (env: Pick<MoveEnv, "sleep">) =>
	env.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

/**
 * Shuts a machine down the normal way and waits until it is off. It never forces it off: when it is still running after `waitMs` the call
 * fails and the machine keeps running.
 */
export async function shutDownClean(
	env: Pick<MoveEnv, "awayWait" | "sleep">,
	side: Pick<MoveSide, "box" | "vm" | "label">,
	name: string,
	opts: { waitMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
	const waitMs = opts.waitMs ?? SHUTDOWN_WAIT_MS;
	const pollMs = opts.pollMs ?? 2_000;
	const first = await onSide(env, side, () => side.vm.get(name));
	if (!first)
		throw new NeoError("NOT_FOUND", `${name} is not on ${side.label}`);
	if (first.state === "stopped") return;
	await onSide(env, side, () => side.vm.power(name, "shutdown"));
	let waited = 0;
	for (;;) {
		opts.signal?.throwIfAborted();
		const now = await onSide(env, side, () => side.vm.get(name));
		if (!now)
			throw new NeoError("NOT_FOUND", `${name} is not on ${side.label}`);
		if (now.state === "stopped") return;
		if (waited >= waitMs)
			throw new NeoError(
				"CONFLICT",
				`${name} did not shut down within ${Math.round(waitMs / 60_000)} minutes. It keeps running; shut it down yourself and try again`,
			);
		await sleepOf(env)(pollMs);
		waited += pollMs;
	}
}

// ---- firmware ----

export interface FirmwareState {
	nvram: string | null;
	tpm: FirmwareFile[] | null;
}

export async function readFirmware(
	side: MoveSide,
	name: string,
	uuid: string,
): Promise<FirmwareState> {
	const read = await side.helper.call("vm.firmware.read", { name, uuid });
	return { nvram: read.nvram, tpm: read.tpm };
}

export const hasFirmware = (f: FirmwareState): boolean =>
	f.nvram !== null || (f.tpm?.length ?? 0) > 0;

// The firmware steps of a move, and what each one leaves when it is cut off (the helper's rules, `helper/firmware.ts`):
//
//   stage          cut off: some `.neo-new` files on the target, nothing live changed. `revert` removes them (undo, early or by the recovery).
//   commit (keep)  cut off: a half commit (each file is live or set aside, never lost). Run `commit` again: it finishes from where it
//                  stopped (`finishMove`, after a panel that died); or `revert` puts the old state back (`undoMove`, after a failure).
//                  The helper does not undo a failed commit itself.
//   settle         cut off: some kept files are left. `finishMove` runs again (the row stays `moving` until `settle` has answered).
//   revert         cut off: run `revert` again (a file it put back holds the state from before, `was`).
//
// The row of the original owns what a commit keeps: it is closed (`kept`) only after `settle`, and removed only after `revert`.
// No step destroys a file: what it removes or replaces the helper copies aside first (`helper/firmware-aside.ts`), and a deletion of
// the copy by libvirt asks for that copy before it (`keepBeforeDelete`).
//
// The target may hold files of the machine before the move: a deleted original leaves its own in libvirt's folders, and no operation of
// the helper removes them. The job writes down what they hold (`firmwareBefore` of the row) before it stages: the commit replaces exactly
// that, and an undo puts exactly that back. A copy that has run since the move began has state of its own (`closeOnCopy`).

/**
 * What the UEFI and TPM files hold that the target has for this machine now (`{}`: none). Files that no machine there owns are what a
 * deleted original left, and the move replaces them. Files that a machine there owns are refused, whatever that machine is called now
 * (`firmwareHolders`). A UEFI machine is refused too when the file is not made yet but a definition there names it: both machines would
 * use one file.
 */
export async function targetFirmware(
	env: MoveEnv,
	who: Pick<MachineDetail, "name" | "firmware"> & { uuid: string },
): Promise<FirmwareFingerprint> {
	const state = await onSide(env, env.to, () =>
		readFirmware(env.to, who.name, who.uuid),
	);
	if (hasFirmware(state) || who.firmware !== "bios") {
		const owners = await onSide(env, env.to, () =>
			env.to.vm.firmwareHolders({ name: who.name, uuid: who.uuid }),
		);
		if (owners.length > 0)
			throw new NeoError(
				"CONFLICT",
				`${env.to.label} has UEFI or TPM files of ${who.name} that belong to a machine defined there (${owners.slice(0, 3).join(", ")}), so the move does not write over them. Delete that machine on ${env.to.label} first, if you do not need it, and try again`,
			);
	}
	return fingerprintOf(state);
}

/**
 * What the live files of the target hold before the move's commit (`was`: what the job wrote down before it staged, which is the commit's
 * own `expect` too) and after it (`expect`: what the original holds, which the move never touches). A revert sends both, so that it does
 * not replace state a machine that has run on the target wrote since.
 */
export async function firmwareChecks(
	env: MoveEnv,
	row: OriginalRow,
): Promise<
	{ expect: FirmwareFingerprint; was: FirmwareFingerprint } | undefined
> {
	const staged = await readOriginal(env, row);
	// Only asked when `onlyOnTarget` found nothing the first box lacks: with an unreadable one that means nothing that was copied is on
	// the target, so a revert without checks has nothing of the guest's to replace.
	if (!staged) return undefined;
	return {
		was: row.firmwareBefore,
		expect: fingerprintAfter(row.firmwareBefore, {
			nvram: staged.nvram,
			tpm: staged.tpm ?? [],
		}),
	};
}

const sameFingerprint = (
	a: FirmwareFingerprint,
	b: FirmwareFingerprint,
): boolean =>
	Object.keys(a).length === Object.keys(b).length &&
	Object.entries(a).every(([key, value]) => b[key] === value);

/** The helper refused a commit or a revert because the live files hold state the guest wrote since. */
export const firmwareChanged = (error: unknown): boolean =>
	error instanceof NeoError &&
	error.code === "CONFLICT" &&
	error.message.includes(FIRMWARE_CHANGED);

/** Whether two states are the same files with the same bytes (the order of the TPM files does not matter). */
export function sameFirmware(a: FirmwareState, b: FirmwareState): boolean {
	if ((a.nvram ?? null) !== (b.nvram ?? null)) return false;
	const key = (f: FirmwareState) =>
		JSON.stringify(
			[...(f.tpm ?? [])]
				.map((t) => [t.name, t.data])
				.sort((x, y) => (x[0] ?? "").localeCompare(y[0] ?? "")),
		);
	return key(a) === key(b);
}

/** A commit whose answer was lost is asked again: "nothing is staged" says it was done. */
const nothingStaged = (error: unknown): boolean =>
	error instanceof NeoError &&
	error.code === "NOT_FOUND" &&
	/Nothing is staged/.test(error.message);

/** One write step on a side's firmware files, said in the log when the helper set older files aside. */
async function writeFirmware(
	env: MoveEnv,
	side: MoveSide,
	args: HelperArgs<"vm.firmware.write">,
): Promise<void> {
	const done = await onSide(env, side, () =>
		side.helper.call("vm.firmware.write", args),
	);
	if (done.kept) env.log(keptText(args.name, side.label, done.kept));
}

/**
 * Before the copy on the target is deleted with its files: the helper copies them aside. Throws when it cannot, and then nothing is
 * deleted. `now`: the name the box knows the machine by now (its UEFI file has that one, or the move's). Returns where they are.
 */
async function keepBeforeDelete(
	env: MoveEnv,
	row: Pick<OriginalRow, "name" | "uuid">,
	now: string,
): Promise<string | null> {
	const kept = await onSide(env, env.to, () =>
		keepFirmware(env.to.helper, row.uuid, [row.name, now]),
	);
	if (kept) env.log(keptText(row.name, env.to.label, kept));
	return kept;
}

/**
 * What the copy's definition names that `keepBeforeDelete` does not see: libvirt would delete those files with the machine, and no copy
 * would be kept. A copy with any is not deleted but taken out of libvirt (`retire`), which leaves all its UEFI and TPM files. New moves
 * refuse such a machine (`move-firmware.ts`); one that was moved before that, or was changed by hand since, still comes here.
 */
const notKept = async (
	env: MoveEnv,
	row: Pick<OriginalRow, "name">,
	now: string,
): Promise<FirmwareElsewhere[]> =>
	firmwareElsewhere(await onSide(env, env.to, () => env.to.vm.dumpXml(now)), [
		row.name,
		now,
	]);

const stayText = (
	env: MoveEnv,
	name: string,
	found: readonly FirmwareElsewhere[],
) =>
	`The UEFI and TPM files of ${name} were not deleted: they stay on ${env.to.label} where they are (${saidElsewhere(found)})`;

export async function stageFirmware(
	env: MoveEnv,
	side: MoveSide,
	name: string,
	uuid: string,
	state: FirmwareState,
): Promise<void> {
	if (!hasFirmware(state)) return;
	await writeFirmware(env, side, {
		name,
		uuid,
		step: "stage",
		...(state.nvram !== null ? { nvram: state.nvram } : {}),
		...(state.tpm && state.tpm.length > 0 ? { tpm: state.tpm } : {}),
	});
}

/**
 * Commits what was staged over `expect` (what the target held before); the old state is kept beside it until `settle`, so that a
 * revert can put it back.
 */
export async function commitFirmware(
	env: MoveEnv,
	side: MoveSide,
	name: string,
	uuid: string,
	expect: FirmwareFingerprint,
): Promise<void> {
	await onSide(env, side, () =>
		side.helper
			.call("vm.firmware.write", {
				name,
				uuid,
				step: "commit",
				keep: true,
				expect,
			})
			.then(
				() => undefined,
				(error: unknown) => {
					if (nothingStaged(error)) return undefined;
					throw error;
				},
			),
	);
}

export async function settleFirmware(
	env: MoveEnv,
	side: MoveSide,
	name: string,
	uuid: string,
): Promise<void> {
	await writeFirmware(env, side, { name, uuid, step: "settle" });
}

/**
 * Removes what a stage and a commit left beside the live files of the target (staged and kept files); the live files stay as they are.
 * A machine that runs does not use those files, so it may run. Nothing else would ever look at them once the row is closed, and the next
 * move or restore of the machine to this box would be refused because of them.
 */
export async function tidyFirmware(
	env: MoveEnv,
	row: Pick<OriginalRow, "name" | "uuid">,
): Promise<void> {
	await writeFirmware(env, env.to, {
		name: row.name,
		uuid: row.uuid,
		step: "discard",
	});
	await settleFirmware(env, env.to, row.name, row.uuid);
}

/** Removes what is staged and puts back what a commit kept; with `check` only over live files that still hold what the commit wrote. */
export async function revertFirmware(
	env: MoveEnv,
	side: MoveSide,
	name: string,
	uuid: string,
	check?: { expect: FirmwareFingerprint; was: FirmwareFingerprint },
): Promise<void> {
	await writeFirmware(env, side, {
		name,
		uuid,
		step: "revert",
		...(check ? { expect: check.expect, was: check.was } : {}),
	});
}

// ---- the last copy ----
//
// The move only ever copies the original's UEFI and TPM files, so while the first box has them nothing on the target is the only copy.
// Once the original has left the first box its files there are the very ones that were moved, each one and no other, or what is on the
// target, staged or in place, may be all there is, and nothing that would delete it is done. That holds also when somebody defined the
// original again and its files differ: a start that changed them and a start that made new, empty ones look the same afterwards. Only an
// original that never left (`stayed`) has files of its own that may differ, until one was found missing or empty (never the newer one).
//
// What a look finds is written down (`noteFirst`), because a later start hides it; what is said about it is `move-says.ts`.

const keysOf = (files: FirmwareFingerprint, kind: FirmwareKind): string[] =>
	Object.keys(files).filter((key) =>
		kind === "nvram" ? key === "nvram" : key.startsWith("tpm/"),
	);

const EMPTY = createHash("sha256").digest("hex");
const fileOf = (key: string) =>
	key === "nvram" ? "the UEFI variables file" : key.slice("tpm/".length);

/** A deletion was refused because it could have taken the last copy; the message is for the owner. */
export class LastCopyError extends NeoError {
	constructor(message: string) {
		super("CONFLICT", message);
	}
}

const readTarget = (env: MoveEnv, row: Pick<OriginalRow, "name" | "uuid">) =>
	onSide(env, env.to, () =>
		env.to.helper.call("vm.firmware.read", {
			name: row.name,
			uuid: row.uuid,
		}),
	);

/** A box that does not answer: it can be asked again, nothing is concluded from it. */
const away = (error: unknown): boolean =>
	error instanceof NeoError && error.code === "UNAVAILABLE";

/**
 * Whether a failed read says nothing yet: the box is away and is asked again. A helper that does not answer in time while its box
 * answers for the machine is not away: its disk hangs, and waiting for it would never end.
 */
async function noAnswer(
	side: MoveSide,
	name: string,
	error: unknown,
): Promise<boolean> {
	if (!away(error)) return false;
	if (!/did not answer in time/.test((error as Error).message)) return true;
	return side.vm.get(name).then(
		() => false,
		() => true,
	);
}

/** Whether the target answers but cannot read its own UEFI and TPM files (a failing disk there). A box that is away is thrown. */
const targetBlind = (env: MoveEnv, row: Pick<OriginalRow, "name" | "uuid">) =>
	readTarget(env, row).then(
		() => false,
		async (error: unknown) => {
			if (await noAnswer(env.to, row.name, error)) throw error;
			return true;
		},
	);

const stagedOn = (skipped: string[], uuid: string) => ({
	tpm: skipped.some((entry) => entry.endsWith(NEW_SUFFIX)),
	nvram: skipped.some((entry) => isStagedNvram(entry, uuid)),
});

/**
 * Whether a file of this kind that was copied is missing or empty now (all of them, for a move that noted nothing). One that was empty
 * when it was copied held nothing that could be lost.
 */
const missing = (
	copied: FirmwareFingerprint | null | undefined,
	own: FirmwareFingerprint,
	kind: FirmwareKind,
): boolean =>
	copied
		? keysOf(copied, kind).some(
				(key) =>
					copied[key] !== EMPTY &&
					(own[key] === undefined || own[key] === EMPTY),
			)
		: keysOf(own, kind).length === 0;

/**
 * How the first box fails to hold this kind of what was copied (null: it holds it; `own` is what it has now). `defined`: the original is
 * defined there, which counts only for one that never left. A move that noted nothing cannot be compared: there, presence counts until
 * the box was found without them.
 */
function differences(
	env: MoveEnv,
	uuid: string,
	own: FirmwareFingerprint,
	kind: FirmwareKind,
	defined: boolean,
): string[] | null {
	const facts = env.originals.facts(uuid);
	const recorded = facts?.original ?? {};
	const copied = facts?.original ? keysOf(recorded, kind) : null;
	if (copied?.length === 0) return null; // it never had any, so there is nothing it could have lost
	const held = keysOf(own, kind);
	const lost = facts?.lost.includes(kind) === true;
	if (!copied) return held.length === 0 || lost ? [] : null;
	// (the move is marked `moving` before the original is retired, so one that is still `copying` never took it from its box)
	const stayed = facts?.stayed || env.originals.get(uuid)?.state === "copying";
	if (defined && stayed && !lost && !missing(recorded, own, kind)) return null;
	const out = copied
		.filter((key) => own[key] !== recorded[key])
		.map(
			(key) =>
				`${fileOf(key)} is ${own[key] === undefined ? "missing" : own[key] === EMPTY ? "empty" : "not the one that was moved"}`,
		);
	for (const key of held)
		if (!copied.includes(key))
			out.push(`${fileOf(key)} was not there when it was moved`);
	return out.length > 0 ? out : null;
}

/**
 * Writes down what a look at the first box finds of these kinds, before anything can hide it. A moved file that is missing or empty is
 * lost whoever defined the original. Files that differ, or cannot be read (`own` null), are lost only while nothing defines the original
 * there: beside a definition they may be what it wrote, which "Settle" can still take over.
 */
function noteFirst(
	env: MoveEnv,
	uuid: string,
	own: FirmwareFingerprint | null,
	kinds: readonly FirmwareKind[],
	defined: boolean,
): void {
	const facts = env.originals.facts(uuid);
	const gone = kinds.filter(
		(kind) => own !== null && missing(facts?.original, own, kind),
	);
	const lost = defined ? gone : kinds;
	const add = (
		was: FirmwareKind[] | undefined,
		more: readonly FirmwareKind[],
	) => [...new Set([...(was ?? []), ...more])];
	if (lost.length > 0)
		env.originals.setFacts(uuid, {
			lost: add(facts?.lost, lost),
			gone: add(facts?.gone, gone),
		});
}

/**
 * Before the original is defined again: what is on the first box now is written down. A step that is cut after the define (a box that
 * drops out, a panel that dies) would leave nothing that says whether the files were wrong before a start, or right. It stops nothing: a
 * first box that cannot be read, or does not answer, counts as not having them.
 */
export async function noteBeforeDefine(
	env: MoveEnv,
	row: Pick<OriginalRow, "name" | "uuid">,
	defined = false,
): Promise<void> {
	const recorded = env.originals.facts(row.uuid)?.original;
	if (!recorded) return;
	const read = await readOriginal(env, row).catch(() => null);
	const own = read && fingerprintOf(read);
	const kinds = (["tpm", "nvram"] as const).filter(
		(kind) => keysOf(recorded, kind).length > 0,
	);
	const wrong = kinds.filter(
		(kind) => differences(env, row.uuid, own ?? {}, kind, defined) !== null,
	);
	noteFirst(env, row.uuid, own, wrong, defined);
	env.originals.setFacts(row.uuid, {
		whole: kinds.filter(
			(kind) =>
				env.originals.facts(row.uuid)?.whole.includes(kind) ||
				keysOf(recorded, kind).every((key) => own?.[key] === recorded[key]),
		),
	});
}

/**
 * The original was defined again and is dropped now ("defined on both boxes"): it may have run, so what it holds now is what the kept
 * original holds. Not for a kind that was found lost, or of which a moved file is missing or empty now: neither a later start nor a
 * damaged file stands for what was moved.
 */
export async function noteKeptOriginal(
	env: MoveEnv,
	row: Pick<OriginalRow, "name" | "uuid">,
): Promise<void> {
	const facts = env.originals.facts(row.uuid);
	if (!facts?.original) return;
	const read = await readOriginal(env, row);
	if (!read) return;
	const now = fingerprintOf(read);
	const original = { ...facts.original };
	for (const kind of ["tpm", "nvram"] as const) {
		if (
			facts.lost.includes(kind) ||
			keysOf(now, kind).length === 0 ||
			missing(facts.original, now, kind)
		)
			continue;
		for (const key of keysOf(original, kind)) delete original[key];
		for (const key of keysOf(now, kind)) original[key] = now[key] as string;
	}
	const replaced = !sameFingerprint(original, facts.original);
	env.originals.setFacts(row.uuid, {
		original,
		...(replaced ? { waiting: true } : {}),
	});
}

/**
 * The kinds "Go back" would be refused for later (`onlyOnTarget`), for the choices of "Settle this move" to say whether going back is
 * possible. `takesOver`: the choice takes what the first box holds now for the original's (`noteKeptOriginal`), so only a file that
 * is missing, empty or was found lost stands against it.
 */
export async function goBackRefused(
	env: MoveEnv,
	row: Pick<OriginalRow, "name" | "uuid">,
	takesOver: boolean,
): Promise<FirmwareKind[]> {
	const facts = env.originals.facts(row.uuid);
	const copied = facts?.original;
	if (!copied) return [];
	const read = await readOriginal(env, row);
	const own = read ? fingerprintOf(read) : {};
	return (["tpm", "nvram"] as const).filter((kind) => {
		if (keysOf(copied, kind).length === 0) return false;
		if (!takesOver)
			return differences(env, row.uuid, own, kind, false) !== null;
		const changed =
			keysOf(copied, kind).some((key) => own[key] !== copied[key]) ||
			keysOf(own, kind).some((key) => copied[key] === undefined);
		return missing(copied, own, kind) || (facts.lost.includes(kind) && changed);
	});
}

/**
 * The first box's own UEFI and TPM files; null when it answers but cannot read them (a failing disk): it does not hold them then, and
 * no step of a move may fail for good on that. A box that is away is thrown (it can be asked again).
 */
async function readOriginal(
	env: MoveEnv,
	row: Pick<OriginalRow, "name" | "uuid">,
): Promise<FirmwareState | null> {
	try {
		return await onSide(env, env.from, () =>
			readFirmware(env.from, row.name, row.uuid),
		);
	} catch (error) {
		if (await noAnswer(env.from, row.name, error)) throw error;
		env.log(
			`${env.from.label} cannot read the UEFI and TPM files of ${row.name}: ${error instanceof Error ? error.message : "?"}`,
		);
		return null;
	}
}

/** At most two of the differences are named; the message is for a small dialog. */
const clip = (said: string[]) =>
	said.length > 2
		? `${said.slice(0, 2).join(", ")} and ${said.length - 2} more`
		: said.join(", ");

/** State that only the target has, and what the first box holds of it (for the owner). */
export interface OnlyThere extends FirstBox {
	kinds: FirmwareKind[];
	/** The ones of `kinds` of which neod cannot tell whether the first box has them; it was seen to lack the others. */
	unsure: FirmwareKind[];
	/** A copy of one of them waits beside the live files: a move takes the live ones, and it and a restore remove what waits. */
	waiting: boolean;
}

/**
 * The kinds of state that only the target has (null: none): there (staged, or in place and not what was there before the move) and not
 * on the first box. `stagedOnly` for a step that deletes nothing but staged files. A target that is away is thrown; one that cannot
 * read its own files may hold both kinds, and the first box's files decide.
 *
 * Files in place count only once the row holds the definition: before the retire there is no copy and no commit, so what is there is
 * from before the move (and what the target held then is not written down yet).
 */
export async function onlyOnTarget(
	env: MoveEnv,
	row: OriginalRow,
	/**
	 * `note: false` for a look that must write nothing. `takenOver`: for going back, where what the owner took for the original's with
	 * "keep the one on box 2" counts as the original's; nothing is destroyed by it, the copy's files are kept aside.
	 */
	opts: { stagedOnly?: boolean; note?: boolean; takenOver?: boolean } = {},
): Promise<OnlyThere | null> {
	const there = await readTarget(env, row).catch(async (error: unknown) => {
		if (await noAnswer(env.to, row.name, error)) throw error;
		env.log(
			`${env.to.label} cannot read the UEFI and TPM files of ${row.name}: ${error instanceof Error ? error.message : "?"}`,
		);
		return null;
	});
	const live = there ? fingerprintOf(there) : {};
	const staged = there
		? stagedOn(there.skipped, row.uuid)
		: { tpm: true, nvram: true };
	const copied = env.originals.facts(row.uuid)?.original;
	const kinds = (["tpm", "nvram"] as const).filter(
		(kind) =>
			staged[kind] ||
			(!opts.stagedOnly &&
				row.xml !== "" &&
				// in place and not what was there before, or what was copied (the target may have held the very same files)
				keysOf(live, kind).some(
					(key) =>
						live[key] !== row.firmwareBefore[key] ||
						live[key] === copied?.[key],
				)),
	);
	if (kinds.length === 0) return null;
	const read = await readOriginal(env, row);
	const own = read ? fingerprintOf(read) : {};
	const defined = (await machineThere(env, env.from, row)) !== null;
	// What waits or is in place on the target since before the note of the original was replaced is not what it says now
	// (`noteKeptOriginal`): the first box's files matching the note says nothing about it.
	const waiting =
		!opts.takenOver && env.originals.facts(row.uuid)?.waiting === true;
	const apart = (kind: FirmwareKind) =>
		staged[kind] ||
		keysOf(live, kind).some(
			(key) => live[key] !== own[key] && live[key] !== row.firmwareBefore[key],
		);
	const found = kinds.flatMap((kind) => {
		const said = differences(env, row.uuid, own, kind, defined);
		if (said) return [{ kind, said, compared: true }];
		return waiting && apart(kind)
			? [{ kind, said: [] as string[], compared: false }]
			: [];
	});
	if (found.length === 0) return null;
	const only = found.map((f) => f.kind);
	// only what was compared with the note says anything about the first box's files
	const lacked = found.filter((f) => f.compared).map((f) => f.kind);
	if (opts.note !== false)
		noteFirst(env, row.uuid, read && own, lacked, defined);
	const facts = env.originals.facts(row.uuid);
	const said = [...new Set(found.flatMap((f) => f.said))];
	const unsure = only.filter((kind) => !read || !lacked.includes(kind));
	const were = (some: readonly FirmwareKind[]) =>
		some.includes("nvram") ? "were" : "was";
	return {
		kinds: only,
		unsure,
		says: !read
			? `cannot read the ${whatOf(only)} of ${row.name}`
			: lacked.length === 0
				? `may not have the ${whatOf(only)} of ${row.name} that ${were(only)} moved (neod cannot tell whether what is on ${env.to.label} is what was moved)`
				: `no longer has the ${whatOf(lacked)} of ${row.name}${said.length > 0 ? ` that ${were(lacked)} moved (${clip(said)})` : ""}${unsure.length > 0 ? ` and may not have its ${whatOf(unsure)}` : ""}`,
		waiting: there !== null && only.some((kind) => staged[kind]),
		read: read !== null,
		gone: only.filter((kind) => facts?.gone.includes(kind)),
		whole: only.every((kind) => facts?.whole.includes(kind)),
		nothingNewer:
			read !== null &&
			only.every((kind) =>
				keysOf(own, kind).every(
					(key) => own[key] === EMPTY || own[key] === copied?.[key],
				),
			),
	};
}

/** The original never left the first box (see `Facts.stayed`). */
function noteStayed(env: MoveEnv, uuid: string): void {
	if (env.originals.facts(uuid)) env.originals.setFacts(uuid, { stayed: true });
}

/**
 * The owner asks for something now: it counts instead of an earlier choice in "Settle this move" (`MoveFacts.chosen`) and of an earlier
 * request that could not go on (`MoveFacts.asked`).
 */
function forgetChoice(env: MoveEnv, uuid: string): void {
	const facts = env.originals.facts(uuid);
	if (facts?.chosen || facts?.asked)
		env.originals.setFacts(uuid, { chosen: null, asked: null });
}

/** Whether staged files of the move wait on the target (false when the box cannot say). */
export async function stagedFilesStay(
	env: MoveEnv,
	row: Pick<OriginalRow, "name" | "uuid">,
): Promise<boolean> {
	try {
		const staged = stagedOn((await readTarget(env, row)).skipped, row.uuid);
		return staged.tpm || staged.nvram;
	} catch {
		return false;
	}
}

/**
 * Whether a disk of the copy was written since it was read back: the copy has run then, also when it is off again and no file beside its
 * firmware shows it (a BIOS machine, a commit that was settled).
 */
async function copyWrote(env: MoveEnv, row: OriginalRow): Promise<boolean> {
	const checked = env.originals.facts(row.uuid)?.disks ?? {};
	for (const v of row.targetCreated) {
		const was = checked[`${v.pool}/${v.volume}`];
		if (was === undefined) continue;
		const now = await onSide(env, env.to, () =>
			volumePicture(env.to.vm, v.pool, v.volume),
		);
		if (now !== null && now !== was) return true;
	}
	return false;
}

/**
 * The disks of the copy that are not as they were checked, or whose box cannot say: what is on them may be nowhere else. A disk that
 * was never checked (the copy was cut) or is gone is not one of them.
 */
async function writtenSinceCopied(
	env: MoveEnv,
	row: OriginalRow,
): Promise<string[]> {
	const checked = env.originals.facts(row.uuid)?.disks ?? {};
	const written: string[] = [];
	for (const v of row.targetCreated) {
		const was = checked[`${v.pool}/${v.volume}`];
		if (was === undefined) continue;
		const held = (
			await onSide(env, env.to, () =>
				env.to.vm.volumes(v.pool as never, { refresh: true }),
			)
		).find((volume) => volume.name === v.volume);
		if (held && volumeSeen(held) !== was) written.push(v.volume);
	}
	return written;
}

/** The disks of the copy as they look now, by `pool/volume`; one that is not there is left out, one that cannot be told is "?". */
async function copyDisks(
	env: MoveEnv,
	row: OriginalRow,
	target: MachineDetail | null,
): Promise<Record<string, string>> {
	const keys = new Set([
		...row.targetCreated.map((v) => `${v.pool}/${v.volume}`),
		...(target?.disks ?? []).flatMap((d) =>
			d.pool === MOVED_TO && d.volume ? [`${d.pool}/${d.volume}`] : [],
		),
	]);
	const seen: Record<string, string> = {};
	for (const pool of new Set([...keys].map((key) => key.split("/")[0])))
		for (const v of await onSide(env, env.to, () =>
			env.to.vm.volumes(pool as never, { refresh: true }),
		))
			if (keys.has(`${pool}/${v.name}`))
				seen[`${pool}/${v.name}`] = volumeSeen(v) ?? "?";
	return seen;
}

/**
 * What is there of the copy's disks, and whether they were written since the move. "same" only when they are exactly the disks that were
 * checked then: a snapshot makes the machine write into a new file and leaves the checked one as it was.
 */
export async function copyLook(
	env: MoveEnv,
	row: OriginalRow,
	target: MachineDetail | null,
): Promise<{ disks: string[]; age: "newer" | "same" | "unknown" }> {
	const now = Object.entries(await copyDisks(env, row, target));
	const checked = env.originals.facts(row.uuid)?.disks ?? {};
	return {
		disks: now.map(([key]) => key.slice(key.indexOf("/") + 1)),
		age: now.some(
			([key, seen]) =>
				checked[key] !== undefined && seen !== "?" && seen !== checked[key],
		)
			? "newer"
			: now.length > 0 &&
					now.length === Object.keys(checked).length &&
					now.every(([key, seen]) => seen === checked[key])
				? "same"
				: "unknown",
	};
}

/** Whether the copy can be counted on (`MoveFacts.copyGone`); written only when it changed. */
export function noteCopy(env: MoveEnv, uuid: string, there: boolean): void {
	if ((env.originals.facts(uuid)?.copyGone ?? false) === there)
		env.originals.setFacts(uuid, { copyGone: !there });
}

/** Every disk that is there looks as it was noted. One that cannot be told is no "yes". */
const sameDisks = (
	now: Record<string, string>,
	noted: Record<string, string>,
): boolean =>
	Object.entries(now).every(
		([key, seen]) => seen !== "?" && noted[key] === seen,
	);

/**
 * Runs `remove` for the copy on the target only while it is off and `same` says that nobody used it since neod decided. All of it is one
 * call to the box, and nothing inside waits by itself (`same` gets an env that does not): when the box goes away in between, the wait
 * may take a minute, and after it every look is taken again before anything is deleted. `remove` refuses a machine that is not off by
 * itself (`onlyOff`, `retire`), so one that is started at the last moment is never forced off. A copy that is gone is done.
 */
const removeCopy = (
	env: MoveEnv,
	row: Pick<OriginalRow, "name" | "uuid">,
	name: string,
	same: (atOnce: MoveEnv) => Promise<boolean>,
	remove: () => Promise<unknown>,
): Promise<void> =>
	onSide(env, env.to, async () => {
		const now = await env.to.vm.get(name);
		if (now && now.id !== row.uuid) return;
		// (one that is gone is asked to go all the same: the answer tells the panel's own list of that box)
		if (now && (now.state !== "stopped" || !(await same(noWait(env)))))
			throw new NeoError(
				"CONFLICT",
				`${row.name} was started or written to on ${env.to.label} in the meantime, so neod does not delete it`,
			);
		await remove();
	}).catch(goneIsDone);

// ---- facts ----

/**
 * The machine with this UUID on a side; null when the box has none. A copy is identified by its UUID, never by its name: the owner may
 * rename it after the move, and a machine of the same name may be another one. The name is tried first (one call); when it does not
 * lead to this UUID the box's list is searched by UUID, and the result carries the name the box knows the machine by (`.name`), which
 * every later call (power, delete) has to use.
 */
export async function machineThere(
	env: MoveEnv,
	side: MoveSide,
	row: Pick<OriginalRow, "name" | "uuid">,
): Promise<MachineDetail | null> {
	const byName = await onSide(env, side, () => side.vm.get(row.name));
	if (byName && byName.id === row.uuid) return byName;
	const listed = (await onSide(env, side, () => side.vm.list())).find(
		(m) => m.id === row.uuid,
	);
	if (!listed) return null;
	const found = await onSide(env, side, () => side.vm.get(listed.name));
	return found && found.id === row.uuid ? found : null;
}

/**
 * Refuses a definition that came from another box before it is defined on this one. A box is not trusted: it may have been taken over.
 * Only what neod itself writes is accepted (the allow-list of a restore: no `qemu:commandline`, host devices, shared folders, disks outside
 * the machine pool, other loaders); nothing is defined, deleted or started before this passes. `side` is the box that would define it.
 */
export async function assertDefinitionAllowed(
	env: MoveEnv,
	side: MoveSide,
	xml: string,
	sender: MoveSide,
	/** What the move knows: the definition has to be this machine with exactly these disks, nothing else. */
	bound: MoveIdentity,
): Promise<void> {
	const bridges = (await onSide(env, side, () => side.vm.capabilities()))
		.bridges;
	const problems = auditAgentDomain(xml, bridges);
	if (problems.length > 0)
		throw new NeoError(
			"INVALID",
			`${sender.label} sent a machine definition that neod does not accept (${problems.slice(0, 3).join("; ")}). Nothing was changed on ${side.label}, and the machine stays where it is`,
		);
	// The audit looks at the definition against itself. What the move knows is looked at here: whose machine it is, and which disks.
	const parsed = parseDomainXml(xml);
	const used = [...new Set(hardDiskVolumes(xml).map((d) => d.volume))].sort();
	const meant = [...new Set(bound.volumes.map((v) => v.volume))].sort();
	const wrong: string[] = [];
	if (parsed.name !== bound.name)
		wrong.push(`it is named ${parsed.name}, not ${bound.name}`);
	if (parsed.uuid.toLowerCase() !== bound.uuid.toLowerCase())
		wrong.push("it carries another UUID");
	if (used.join("\n") !== meant.join("\n"))
		wrong.push(
			`its disks (${used.join(", ") || "none"}) are not the disks that were copied (${meant.join(", ") || "none"})`,
		);
	if (wrong.length === 0)
		for (const volume of used) {
			if (!(await volumeExists(env, side, MOVED_TO, volume))) continue;
			const holders = await onSide(env, side, () =>
				side.vm.volumeHolders(MOVED_TO, volume),
			);
			if (holders.length > 0)
				wrong.push(`the disk ${volume} belongs to ${holders.join(", ")}`);
		}
	if (wrong.length > 0)
		throw new NeoError(
			"INVALID",
			`${sender.label} sent a machine definition that is not this move's (${wrong.slice(0, 3).join("; ")}). Nothing was changed on ${side.label}, and the machine stays where it is`,
		);
}

/** The machine a move is about: its name, its UUID and the disks that are copied (nothing else may be defined for it). */
export interface MoveIdentity {
	name: string;
	uuid: string;
	volumes: readonly { pool: string; volume: string }[];
}

/**
 * Refuses disks that were copied onto this box when a qcow2 image names another file (a backing file, a data file) or is not what its
 * definition says: libvirt and QEMU (root) would open and relabel that file. The format is what the definition says it is, as the agent of
 * a box looks at a disk it is going to open.
 */
export async function assertDisksSelfContained(
	side: MoveSide,
	xml: string,
): Promise<void> {
	try {
		await assertDefinitionDisksSelfContained(side.vm, hardDiskVolumes(xml));
	} catch (error) {
		if (error instanceof NeoError && error.code === "INVALID")
			throw new NeoError(
				"INVALID",
				`A disk of the machine is not safe to use on ${side.label}: ${error.message.replace(/^That disk image is not safe to use: /, "")}. Nothing was changed, and the machine stays where it is`,
			);
		throw error;
	}
}

/** Whether the volume is in the pool of the box, asked of the box itself (the pool is read again, not taken from a list that may be old). */
export const volumeExists = async (
	env: MoveEnv,
	side: MoveSide,
	pool: string,
	volume: string,
): Promise<boolean> =>
	(
		await onSide(env, side, () =>
			side.vm.volumes(pool as never, { refresh: true }),
		)
	).some((v) => v.name === volume);

/**
 * Before anything of a copy is deleted: the original's disks are on its box, and the row lists them. A row that looks empty (its list of
 * disks did not survive) or a disk that is gone means the copy may be the last one: nothing is deleted then, the move waits for the owner.
 */
async function assertOriginalIntact(
	env: MoveEnv,
	row: OriginalRow,
	deleting: boolean,
): Promise<void> {
	if (!deleting) return;
	if (row.volumes.length === 0)
		throw new NeoError(
			"CONFLICT",
			`neod does not know the disks of ${row.name} any more, so nothing of its copy on ${env.to.label} is deleted`,
		);
	for (const v of row.volumes)
		if (!(await volumeExists(env, env.from, v.pool, v.volume)))
			throw new NeoError(
				"CONFLICT",
				`The disk ${v.volume} of ${row.name} is not on ${env.from.label}, so the copy on ${env.to.label} may be the only one and is kept`,
			);
}

/**
 * Removes the volumes a move made on the target that no machine holds. A volume the machine of the target holds goes with that machine
 * (`deleteMachine` with disks), never alone.
 */
export async function removeTargetVolumes(
	env: MoveEnv,
	row: OriginalRow,
	/** How the disks looked when neod decided (`pool/volume`); one that looks different now is not deleted. */
	noted: Record<string, string> = {},
): Promise<void> {
	for (const v of [...row.targetCreated].reverse()) {
		if (!(await volumeExists(env, env.to, v.pool, v.volume))) continue;
		// one call: after a wait for the box all of it is looked at again
		const holders = await onSide(env, env.to, async () => {
			const held = await env.to.vm.volumeHolders(v.pool as never, v.volume);
			if (held.length > 0) return held;
			const was = noted[`${v.pool}/${v.volume}`];
			const now =
				was === undefined
					? null
					: await volumePicture(env.to.vm, v.pool, v.volume);
			if (now !== null && now !== was)
				throw new NeoError(
					"CONFLICT",
					`The disk ${v.volume} of ${row.name} was written to on ${env.to.label} in the meantime, so neod does not delete it`,
				);
			await env.to.vm.deleteVolume(v.pool as never, v.volume);
			return [];
		}).catch((error: unknown) => {
			if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
				throw error;
			return [];
		});
		if (holders.length > 0)
			env.log(
				`the disk ${v.volume} of the move is held by ${holders.join(", ")} on ${env.to.label} and stays`,
			);
	}
}

async function restoreAutostart(
	env: MoveEnv,
	side: MoveSide,
	name: string,
	want: boolean,
): Promise<void> {
	if (!want) return;
	await onSide(env, side, () =>
		side.vm.updateHardware(name, { autostart: true }),
	).catch((error: unknown) =>
		env.log(
			`autostart of ${name} could not be set again: ${error instanceof Error ? error.message : "?"}`,
		),
	);
}

/**
 * Whether the original can be defined on its first box again: it is there already, or its name is free and the row holds its definition.
 * Asked BEFORE anything of a copy is deleted: what the owner wrote on the copy is not thrown away for a go back that ends in a refusal.
 * Returns the original as its box has it now (by UUID), or null when it has to be defined.
 */
async function originalReady(
	env: MoveEnv,
	row: OriginalRow,
): Promise<MachineDetail | null> {
	const there = await machineThere(env, env.from, row);
	if (there) return there;
	const other = await onSide(env, env.from, () => env.from.vm.get(row.name));
	if (other)
		throw new NeoError(
			"CONFLICT",
			`${env.from.label} has another machine named ${row.name}, so the original cannot be put back. Nothing of the copy was deleted; rename or remove that machine first`,
		);
	if (!row.xml)
		throw new NeoError(
			"INTERNAL",
			`The definition of ${row.name} was not kept, so it cannot be put back`,
		);
	return null;
}

/**
 * Defines the original on its first box again from the definition the row holds (the disks, UEFI variables and TPM state never left).
 * Its autostart is as it was, unless `autostart` is false (the other box could not be asked and may run the copy). Returns the name the
 * original has on its box.
 */
export async function defineOriginal(
	env: MoveEnv,
	row: OriginalRow,
	opts: { autostart?: boolean } = {},
): Promise<string> {
	const ready = await originalReady(env, row);
	if (ready) return ready.name;
	try {
		await onSide(env, env.from, () => env.from.vm.defineXml(row.xml, "create"));
	} catch (error) {
		// an answer that never came: the machine is there when the box has it with this UUID
		if (!(await machineThere(env, env.from, row))) throw error;
	}
	await restoreAutostart(
		env,
		env.from,
		row.name,
		row.autostart && opts.autostart !== false,
	);
	return row.name;
}

/**
 * Removes what a commit kept on the target and leaves what was staged there: the staged files can be the only copy of the machine's TPM
 * keys. They do not stand in the way of a later stage (only kept files do), which removes them itself.
 */
export async function keepStaged(
	env: MoveEnv,
	row: Pick<OriginalRow, "name" | "uuid">,
	why: string,
): Promise<void> {
	await settleFirmware(env, env.to, row.name, row.uuid);
	env.log(
		`any staged UEFI and TPM files of ${row.name} on ${env.to.label} stay: ${why}`,
	);
}

/**
 * Whether the first box can still show what was staged from it: the files of the original that a machine of this kind has. A box that
 * cannot read them counts as not showing them; a box that is away is thrown (it can be asked again).
 */
async function originalFirmwareThere(
	env: MoveEnv,
	row: OriginalRow,
	machine: Pick<MachineDetail, "firmware" | "tpm">,
): Promise<boolean> {
	const own = await readOriginal(env, row);
	return (
		own !== null &&
		(machine.firmware === "bios" || own.nvram !== null) &&
		(!machine.tpm || (own.tpm?.length ?? 0) > 0)
	);
}

/** A machine that ran before the move and that nothing starts for the owner (it cannot be known what they did meanwhile). */
export function noteOff(
	originals: OriginalStore,
	row: Pick<OriginalRow, "name" | "uuid" | "startAfter">,
	box: BoxId,
	label: string,
	/** Something else to know about it (a sentence). */
	more = "",
): void {
	if (!row.startAfter) return;
	originals.addNote({
		uuid: row.uuid,
		name: row.name,
		box,
		text: `${row.name} ran before the move. It is defined and stopped on ${label}, and neod does not start it after a move it could not see through: start it when you want it${more ? `. ${more}` : ""}`.slice(
			0,
			400,
		),
	});
}

/** Said on Home while the original is kept: the owner looks at the copy before they delete it. */
function noteCheck(env: MoveEnv, row: OriginalRow, text: string): void {
	env.originals.addNote({
		kind: "ran",
		uuid: row.uuid,
		name: row.name,
		box: env.to.box,
		text: text.slice(0, 400),
	});
}

/**
 * The copy has run on the target since the move began: its UEFI and TPM state is the machine's own now, whatever a cut-off commit had
 * done. The move stands. What the stage and the commit left beside the live files goes first, then the row is closed. What was staged
 * goes only while the first box can still show the original's own files (`originalFirmwareThere`). A failure is thrown and the row stays
 * as it is, so the next pass runs this again.
 */
async function closeOnCopy(
	env: MoveEnv,
	row: OriginalRow,
	target: MachineDetail,
): Promise<void> {
	// Also reached for a copy that never ran: the files on the other box are not the ones the original has (now).
	const what =
		target.state !== "stopped"
			? "ran"
			: (await copyWrote(env, row))
				? "written"
				: "other";
	env.log(
		`${row.name} ${what === "other" ? `has other UEFI or TPM files on ${env.to.label} than the original` : `has run on ${env.to.label} or was written to since the move began`}, so its UEFI and TPM state there stays, the move stands and the original is kept`,
	);
	if (
		(await originalFirmwareThere(env, row, target)) &&
		!(await onlyOnTarget(env, row, { stagedOnly: true }))
	)
		await tidyFirmware(env, row);
	else
		await keepStaged(
			env,
			row,
			`${env.from.label} cannot show the original's own files`,
		);
	if (!target.autostart)
		await restoreAutostart(env, env.to, target.name, row.autostart);
	// the owner did not see this happen: said before they delete the original
	const said = {
		ran: `ran on ${env.to.label} before its move was finished, so the move stands with what it wrote there`,
		written: `was started or written to on ${env.to.label} before its move was finished, so the move stands`,
		other: `has other UEFI or TPM files on ${env.to.label} than the original, so neod leaves them as they are and the move stands`,
	}[what];
	noteCheck(
		env,
		row,
		`${row.name} ${said}. Check that it starts and unlocks its disks as before, and only then delete the original on ${env.from.label}`,
	);
	env.originals.update(row.uuid, { state: "kept" });
}

/**
 * THE one move neod ends by itself although the machine's files are not the ones that were moved any more: it then removes the copy of
 * the disks on the other box, only when it is certain (`ownEnd`), and never touches the original. The owner decided this (2026-12-23).
 * `false` would make every such move a question, with nothing removed; the tests cover both values (`MoveEnv.endsSuchAMove`), and
 * `docs/second-box.md` describes `true`.
 */
export const NEOD_ENDS_SUCH_A_MOVE: boolean = true;

/**
 * `once-it-runs`: everything holds for ending the move but that the machine does not run now, so neod ends it when it runs.
 */
type OwnEnd = "now" | "once-it-runs" | "no";

/**
 * The original on its first box as it is now. A state that is neither running nor off is written down (`MoveFacts.troubled`): switching
 * such a machine off is the natural thing to do, and does not make its disks good.
 */
export async function originalNow(
	env: MoveEnv,
	row: OriginalRow,
): Promise<MachineDetail | null> {
	const now = await machineThere(env, env.from, row);
	if (
		now &&
		now.state !== "running" &&
		now.state !== "stopped" &&
		env.originals.facts(row.uuid)?.troubled !== now.state
	)
		env.originals.setFacts(row.uuid, { troubled: now.state });
	return now;
}

/**
 * Whether neod is certain that the move it takes back is over for the machine, although the first box's files are not the ones that were
 * moved any more while the other box still has those: they were whole when neod put the original back (`whole`), the machine runs on
 * the first box now, so what differs is what it wrote, and the other box holds nothing but copies (no machine of it, which the caller
 * has asked; no UEFI or TPM file that is neither what was there before the move nor what was copied; no disk written since it was
 * checked). Whatever cannot be told is a no, and the move stays a question for the owner. "Runs" proves nothing about the files (one
 * may have been lost and made anew), so ending such a move never removes a UEFI or TPM file that was copied.
 */
async function ownEnd(
	env: MoveEnv,
	row: OriginalRow,
	original: MachineDetail | null,
): Promise<OwnEnd> {
	if (!(env.endsSuchAMove ?? NEOD_ENDS_SUCH_A_MOVE) || !original) return "no";
	const facts = env.originals.facts(row.uuid);
	const copied = facts?.original;
	if (!copied || facts.lost.length > 0 || facts.gone.length > 0) return "no";
	const kinds = (["tpm", "nvram"] as const).filter(
		(kind) => keysOf(copied, kind).length > 0,
	);
	if (!kinds.every((kind) => facts.whole.includes(kind))) return "no";
	const own = await readOriginal(env, row);
	if (!own) return "no";
	const now = fingerprintOf(own);
	if (kinds.some((kind) => missing(copied, now, kind))) return "no";
	const there = await readTarget(env, row).catch(async (error: unknown) => {
		if (await noAnswer(env.to, row.name, error)) throw error;
		return null;
	});
	if (!there) return "no";
	const foreign = Object.entries(fingerprintOf(there)).some(
		([key, value]) =>
			value !== row.firmwareBefore[key] && value !== copied[key],
	);
	if (foreign) return "no";
	for (const v of row.targetCreated) {
		const held = (
			await onSide(env, env.to, () =>
				env.to.vm.volumes(v.pool as never, { refresh: true }),
			)
		).find((volume) => volume.name === v.volume);
		if (!held) continue;
		const seen = volumeSeen(held);
		if (seen === null || seen !== facts.disks[`${v.pool}/${v.volume}`])
			return "no";
	}
	// Only `running` counts: a machine that is paused (an error of its disk does that), crashed, suspended or on its way off may need the
	// copy. Asked again here, because the looks above may have waited minutes for a box.
	return (await originalNow(env, row))?.state === "running"
		? "now"
		: "once-it-runs";
}

export type UndoResult =
	/** The original is defined on its first box again and the move is gone. */
	| "restored"
	/** The machine on the target runs or has run (or cannot be told): the move stands, the original stays. */
	| "target-runs"
	/** It is off, but it was started or written to: the move is finished, the machine stays there and is not started. */
	| "finished";

/**
 * Takes a move back by what the boxes say: the machine on the target goes (with the disks the move made), the firmware state that was
 * staged or committed there is put back, and the original is defined on its first box again. Used when the job fails and after a panel
 * that was killed. It never decides on a box it could not ask (a call that finds the box away waits, then fails, and the row stays for
 * the recovery).
 *
 * The machine is started again only when `start` is set, and only the job's own undo sets it (seconds after it shut the machine down,
 * with the owner watching). A recovery runs later and cannot know what the owner did meanwhile: it leaves the machine stopped.
 */
export async function undoMove(
	env: MoveEnv,
	row: OriginalRow,
	opts: { start?: boolean } = {},
): Promise<UndoResult> {
	try {
		// (the mark below hides that the original never left)
		if (env.originals.get(row.uuid)?.state === "copying")
			noteStayed(env, row.uuid);
		env.originals.update(row.uuid, { state: "undoing" });
	} catch (error) {
		// A full disk of the database must not keep the owner's machine down: the facts of the boxes decide, not this mark.
		env.log(
			`the move could not be marked as being taken back: ${error instanceof Error ? error.message : "?"}`,
		);
	}
	const target = await machineThere(env, env.to, row);
	if (target && target.state !== "stopped") {
		// someone started it: it is the machine that runs now, and the original must not be defined next to it
		await closeOnCopy(env, row, target);
		return "target-runs";
	}
	if (target && (await copyWrote(env, row))) {
		// Started and off again, or only written to. Finishing puts what waits in place, and where the copy wrote state of its own it
		// closes on that: nothing that was staged is thrown away for a disk that was merely touched.
		await finishMove(env, row);
		if (
			!env.originals
				.notes()
				.some((n) => n.uuid === row.uuid && n.kind === "ran")
		)
			noteCheck(
				env,
				row,
				`${row.name} was started or written to on ${env.to.label} before its move was finished, so the move stands. Check that it starts and unlocks its disks as before, and only then delete the original on ${env.from.label}`,
			);
		noteOff(env.originals, row, env.to.box, env.to.label);
		return "finished";
	}
	await assertOriginalIntact(
		env,
		row,
		target !== null || row.targetCreated.length > 0,
	);
	// the original can be defined again: asked before the first deletion
	const before = await originalReady(env, row);
	const both = target !== null && before !== null; // by hand: neod deletes neither then
	const only = await onlyOnTarget(env, row);
	// The machine is back, runs with what it wrote since, and the other box holds nothing but copies: finished like any undo.
	const end: OwnEnd =
		only !== null && target === null ? await ownEnd(env, row, before) : "no";
	const over = end === "now";
	if (only && !over) {
		const who = { name: row.name, from: env.from.label, to: env.to.label };
		if (target) throw new LastCopyError(sayCopy({ ...who, both }, only));
		// No copy is defined: the machine must not stay on no box. Its definition goes back, switched off and without autostart.
		await defineOriginal(env, row, { autostart: false });
		const state = (await originalNow(env, row))?.state ?? "stopped";
		const ends = end === "once-it-runs";
		throw new LastCopyError(sayOriginal({ ...who, state, ends }, only));
	}
	// No definition of the copy any more, but a disk of it was written since it was checked: it ran there, or was written to. Removing
	// the disk is not what taking a move back means then. The original goes back, switched off, and the owner is asked.
	const written = target === null ? await writtenSinceCopied(env, row) : [];
	if (written.length > 0) {
		await noteBeforeDefine(env, row, before !== null);
		await defineOriginal(env, row, { autostart: false });
		const one = written.length === 1;
		throw new LastCopyError(
			`${row.name}: nothing was deleted. The disk${one ? "" : "s"} ${clip(written)} on ${env.to.label} ${one ? "was" : "were"} written since ${one ? "it was" : "they were"} copied, so ${one ? "it" : "they"} may hold newer data than the one${one ? "" : "s"} on ${env.from.label}. ${row.name} is ${before && before.state !== "stopped" ? `on ${env.from.label}, ${before.state}` : `back on ${env.from.label}, switched off`}. "Settle this move" on Home ends the move and keeps ${one ? "that disk" : "those disks"} on ${env.to.label} as ${one ? "a file" : "files"}`,
		);
	}
	// The original is there and is neither running nor off: paused (an error of its disk does that), crashed, suspended, on its way off.
	// Its disks may be in trouble, and the copy is the only other one: once neod has seen that, only an original that runs ends the move.
	// Switched off is not enough then. (Asked again: the looks above may have waited minutes for a box.)
	const now = await originalNow(env, row);
	const troubled = env.originals.facts(row.uuid)?.troubled;
	if (
		troubled &&
		now?.state !== "running" &&
		(target !== null || row.targetCreated.length > 0)
	) {
		if (!now && !target) await defineOriginal(env, row, { autostart: false });
		const is =
			now && now.state !== "stopped"
				? `is on ${env.from.label}, but it does not run there now (${now.state})`
				: `is switched off on ${env.from.label}, and neod saw it there before in the state "${troubled}" and cannot rule out an error of its disk`;
		throw new NeoError(
			"CONFLICT",
			`${row.name} ${is}. So neod keeps the copy of its disks on ${env.to.label}. When ${row.name} runs on ${env.from.label} again, neod ends the move and removes that copy. "Settle this move" on Home shows what is where and deletes nothing`,
		);
	}
	// The UEFI and TPM state first, while the copy is still there to be looked at: the helper does not undo a failed or cut-off commit
	// itself, so this revert is what puts it back (a half commit too). It is checked against what the commit wrote (and `was`, what a
	// revert that was cut off had put back): a copy that has run since has written its own state, which is the machine's now. A failure
	// of the revert itself is not swallowed: the row stays, and the recovery runs it again, so kept files never lose their owner.
	// Without a definition in the row no commit can have happened (it follows the retire, which follows the row's definition).
	// A move that neod ends by itself is not reverted: what was copied differs from the first box's files, and it may be the good one.
	// Only what a commit set aside goes then, as with "Settle this move"; what was copied stays, staged or in place.
	const checks =
		row.xml !== "" && !over ? await firmwareChecks(env, row) : undefined;
	try {
		if (over) {
			await settleFirmware(env, env.to, row.name, row.uuid);
			env.log(
				`${row.name} runs on ${env.from.label} again with other files than were moved, so neod ends the move. What was copied of the UEFI and TPM files of ${row.name} stays on ${env.to.label} (in /var/lib/libvirt): a move or restore of ${row.name} to that box keeps it aside there instead of deleting it`,
			);
		} else await revertFirmware(env, env.to, row.name, row.uuid, checks);
	} catch (error) {
		if (target && firmwareChanged(error)) {
			await closeOnCopy(env, row, target);
			return "target-runs";
		}
		// a box that answers while its helper does not is not away: waiting would leave the machine on no box for good
		if (await noAnswer(env.to, row.name, error)) throw error;
		const stuck = `${env.to.label} could not clear its own UEFI and TPM files of ${row.name} (${(error instanceof Error ? error.message : "?").slice(0, 120)})`;
		if (target) {
			// while both boxes define it a deletion by name is refused: it is not advised then
			const way = both
				? `${env.from.label} defines ${row.name} too: settle it on Home first`
				: `${env.from.label} has the files that were moved: delete ${row.name} on ${env.to.label}, and neod puts it back on ${env.from.label}`;
			throw new NeoError("CONFLICT", `${stuck}. ${way}`);
		}
		// No machine of this UUID is there and the first box has the files (asked above): it goes back now, the rest is tried again.
		// That they are the moved ones is written down: a start changes them, and what waits on the target is then the older state.
		await noteBeforeDefine(env, row, before !== null);
		await defineOriginal(env, row, { autostart: false });
		throw new NeoError(
			"CONFLICT",
			`${row.name} is ${before && before.state !== "stopped" ? `on ${env.from.label}, ${before.state}` : `back on ${env.from.label}, switched off`}. ${stuck}, so neod tries that again`,
		);
	}
	if (target) {
		// Deleting a machine takes its UEFI and TPM files with it. Files that were there before the move are not the copy's: then only its
		// definition goes, and the disks the move made follow below.
		// The same for files that would be deleted with it and that the helper cannot keep a copy of.
		const heldFiles = Object.keys(row.firmwareBefore).length > 0;
		const apart = await notKept(env, row, target.name);
		const stay = heldFiles || apart.length > 0;
		if (!stay) await keepBeforeDelete(env, row, target.name);
		await removeCopy(
			env,
			row,
			target.name,
			async (atOnce) => !(await copyWrote(atOnce, row)),
			async () => {
				if (stay) await env.to.vm.retire(target.name);
				else
					await env.to.vm.deleteMachine(target.name, {
						deleteDisks: true,
						onlyOff: true,
					});
			},
		);
		if (apart.length > 0) env.log(stayText(env, row.name, apart));
	}
	await removeTargetVolumes(env, row, env.originals.facts(row.uuid)?.disks);
	// the target is proven to have no machine of this UUID: only now is the original defined (and started) again
	const name = await defineOriginal(env, row);
	// (a refusal before this had put the original back without autostart)
	const seen = env.originals.facts(row.uuid);
	if (seen?.lost.length || seen?.whole.length)
		await restoreAutostart(env, env.from, name, row.autostart);
	env.originals.remove(row.uuid);
	if (row.startAfter && opts.start === true) await startAgain(env, name);
	return "restored";
}

/**
 * The job's own start of the original when it is CERTAIN that the other box cannot have the machine (the retire never happened): it
 * asks the first box only, never waits for the other one, and starts the machine when it is defined there and stopped. Returns what the
 * owner must be told when it stays off because of its UEFI or TPM files.
 */
export async function startOriginalNow(
	env: MoveEnv,
	row: OriginalRow,
): Promise<string | null> {
	try {
		noteStayed(env, row.uuid);
		const there = await machineThere(env, env.from, row);
		if (there?.state !== "stopped") return null;
		// A start without the files makes new, empty ones: not while the copies of the old ones wait on the other box.
		const recorded = env.originals.facts(row.uuid)?.original;
		if (recorded && Object.keys(recorded).length > 0) {
			const read = await readOriginal(env, row);
			const own = read ? fingerprintOf(read) : {};
			const gone = (["tpm", "nvram"] as const).filter(
				(kind) => differences(env, row.uuid, own, kind, true) !== null,
			);
			if (gone.length > 0) {
				noteFirst(env, row.uuid, read && own, gone, false);
				const off = `${row.name} is off: ${env.from.label} ${read ? "no longer has" : "cannot read"} its ${whatOf(gone)}, and a start would make new, empty files`;
				env.log(off);
				return off;
			}
		}
		await startAgain(env, there.name);
	} catch (error) {
		env.log(
			`${row.name} could not be started right away: ${error instanceof Error ? error.message : "?"}`,
		);
	}
	return null;
}

/** Starts the original on its first box (the job's own undo, or a go back); a failure is told, nothing else depends on it. */
export async function startAgain(env: MoveEnv, name: string): Promise<void> {
	await onSide(env, env.from, () => env.from.vm.power(name, "start")).catch(
		(error: unknown) =>
			env.log(
				`${name} could not be started again: ${error instanceof Error ? error.message : "?"}`,
			),
	);
}

/**
 * Finishes a move whose machine is defined on the target and whose original is retired: a commit of the firmware state that was cut off
 * is finished (the helper runs it again from where it stopped; "Nothing is staged" says it is done), the state is the original's (the
 * original's own is kept untouched, so it is the truth), the kept copy of the old state goes (`settle`), autostart is as it was, the
 * row is `kept`. A copy that has run already keeps its own state, and the move is closed too (`closeOnCopy`): no commit could ever end
 * over it. Any other firmware step that fails is thrown and the row stays as it is: the row owns the kept files until `settle` has
 * answered, and the recovery (every five minutes, and when a box comes back) runs this again.
 */
export async function finishMove(
	env: MoveEnv,
	row: OriginalRow,
): Promise<void> {
	const target = await machineThere(env, env.to, row);
	if (!target)
		throw new NeoError("NOT_FOUND", `${row.name} is not on ${env.to.label}`);
	if (target.state !== "stopped") return closeOnCopy(env, row, target);
	const before = row.firmwareBefore;
	// 1. a commit that was cut off (or never ran) is finished; it is refused when the copy has written state of its own meanwhile
	try {
		await commitFirmware(env, env.to, row.name, row.uuid, before);
	} catch (error) {
		if (!firmwareChanged(error)) throw error;
		return closeOnCopy(env, row, target);
	}
	// 2. The target does not hold the original's state though nothing is staged: what was staged is lost (a power cut there). What a
	// commit had done by then is put back, and the state is staged again. The revert refuses over state the copy wrote; a target that
	// then still holds something else has it from the copy too, and keeps it.
	const want = await readOriginal(env, row);
	const holds = async () =>
		fingerprintOf(
			await onSide(env, env.to, () => readFirmware(env.to, row.name, row.uuid)),
		);
	// (not when the first box cannot show what was copied: there is nothing to stage again from, and what the commit put on the target
	// is the only copy)
	const recorded = env.originals.facts(row.uuid)?.original;
	const lacking =
		!want ||
		(recorded &&
			(["tpm", "nvram"] as const).some(
				(kind) =>
					differences(env, row.uuid, fingerprintOf(want), kind, false) !== null,
			));
	if (want && !lacking && hasFirmware(want)) {
		const after = fingerprintAfter(before, {
			nvram: want.nvram,
			tpm: want.tpm ?? [],
		});
		if (!sameFingerprint(await holds(), after)) {
			try {
				await revertFirmware(env, env.to, row.name, row.uuid, {
					expect: after,
					was: before,
				});
			} catch (error) {
				if (!firmwareChanged(error)) throw error;
				return closeOnCopy(env, row, target);
			}
			if (sameFingerprint(await holds(), before)) {
				await stageFirmware(env, env.to, row.name, row.uuid, want);
				await commitFirmware(env, env.to, row.name, row.uuid, before);
			}
		}
	} else if (lacking) {
		const there = recorded ? await holds() : {};
		if (
			!recorded ||
			Object.entries(recorded).some(([key, value]) => there[key] !== value)
		)
			noteCheck(
				env,
				row,
				`neod could not compare the UEFI and TPM files of ${row.name} on ${env.to.label} with the original's. Check that it starts and unlocks its disks before you delete the original on ${env.from.label}`,
			);
	}
	// 3. the old state of the target is final
	await settleFirmware(env, env.to, row.name, row.uuid);
	if (!target.autostart)
		await restoreAutostart(env, env.to, target.name, row.autostart);
	env.originals.update(row.uuid, { state: "kept" });
}

/** The original can come back: its disks are there and its name is free on the first box. */
async function assertOriginalCanReturn(
	env: MoveEnv,
	row: OriginalRow,
): Promise<void> {
	for (const v of row.volumes)
		if (!(await volumeExists(env, env.from, v.pool, v.volume)))
			throw new NeoError(
				"CONFLICT",
				`The disk ${v.volume} of the original is not on ${env.from.label} any more, so the machine cannot go back and the copy on ${env.to.label} is left alone`,
			);
	// the name of the original must be free before the copy is touched
	await originalReady(env, row);
}

/**
 * Going back deletes the copy, which takes its UEFI and TPM files with it (the staged ones too): refused where the first box does not
 * have them, or nobody can tell. Asked while the copy still runs. `note: false` for a look that writes nothing.
 */
async function assertCopyMayGo(
	env: MoveEnv,
	row: OriginalRow,
	opts: { note?: boolean } = {},
): Promise<void> {
	const blind = await targetBlind(env, row);
	const both = (await machineThere(env, env.from, row)) !== null;
	// (what the owner took over with "keep the one on box 2" is the original's: going back to it is what that choice said)
	const only = await onlyOnTarget(env, row, { ...opts, takenOver: true });
	const cannot = `${env.to.label} cannot read its own UEFI and TPM files of ${row.name}`;
	if (only) {
		const untold =
			!row.startAfter && !env.originals.facts(row.uuid)?.original
				? `. A machine that never started on ${env.from.label} has no such files there; neod cannot tell that for this move`
				: "";
		const way = blind
			? `${cannot} either: put its disk right first`
			: both
				? `${row.name} is defined on ${env.from.label} too: if it ran there since the move, settle it on Home first, then go back`
				: only.waiting
					? `What was copied waits on ${env.to.label} as files ending in .neo-new in /var/lib/libvirt: neod does not put them in place, and a move or a restore of ${row.name} to that box keeps them aside there`
					: `To have it on ${env.from.label} with these files, delete the original and then move it there`;
		throw new LastCopyError(
			`${row.name} cannot go back: ${env.from.label} ${only.says}, and deleting the copy could delete the only one. Nothing was deleted, it stays on ${env.to.label}. ${way}${untold}`.slice(
				0,
				500,
			),
		);
	}
	if (blind) {
		// Deleting the copy is only advised where it can be done (not while both boxes define the machine) and where the files of
		// the first box were compared, not just found.
		const way = both
			? `${env.from.label} defines it too: settle it on Home first`
			: env.originals.facts(row.uuid)?.original
				? `${env.from.label} still has the files that were moved: delete ${row.name} on ${env.to.label} (what was written there since the move is lost, as with going back), then go back`
				: `neod cannot compare the files of this move with those on ${env.from.label}: put the disk of ${env.to.label} right first`;
		throw new NeoError(
			"CONFLICT",
			`${row.name} cannot go back yet: ${cannot}. Nothing was deleted. ${way}`.slice(
				0,
				500,
			),
		);
	}
}

/**
 * Why going back would be refused now, in the words of the refusal (null: it would not be), for the dialog that asks. Writes nothing. A
 * box that does not answer is thrown.
 */
export async function whyNotBack(
	env: MoveEnv,
	row: OriginalRow,
): Promise<string | null> {
	try {
		await assertOriginalCanReturn(env, row);
		if (await machineThere(env, env.to, row))
			await assertCopyMayGo(env, row, { note: false });
		return null;
	} catch (error) {
		if (!(error instanceof NeoError) || away(error)) throw error;
		return error.message;
	}
}

/** What going back did. */
export interface WentBack {
	started: boolean;
	/** Home says already that the machine is off, and why. */
	told: boolean;
	/** Where the target keeps a copy of the UEFI and TPM files of the machine that was deleted there (null: it had none). */
	kept: string | null;
	/** They were not deleted at all: the helper could not have kept a copy of each (`notKept`). */
	stay: boolean;
}

/** Why something the owner asked for could not go on, as a part of a sentence: a box that is silent, or only its helper. */
export async function whyStopped(
	env: MoveEnv,
	row: Pick<OriginalRow, "name">,
	error: unknown,
): Promise<string> {
	const silent: string[] = [];
	for (const side of [env.from, env.to])
		await side.vm.get(row.name).catch((e: unknown) => {
			if (away(e)) silent.push(side.label);
		});
	if (silent.length > 0) return `${silent.join(" and ")} did not answer`;
	const said = error instanceof Error ? error.message : "?";
	return /did not answer in time/.test(said)
		? `a step took too long although both boxes answer (${said.slice(0, 100)})`
		: "the connection to a box was lost in between";
}

/**
 * Something the owner asked for (going back, deleting the original) is not done now and not later by itself: the move is a finished one
 * again, and Home asks (`sayAsked`) until the owner asks anew or calls it off.
 */
export function askAgain(
	env: MoveEnv,
	row: Pick<OriginalRow, "uuid">,
	what: "back" | "delete",
	why: string,
): void {
	env.originals.setFacts(row.uuid, {
		asked: { what, why: why.slice(0, 200) },
	});
	env.originals.update(row.uuid, { state: "kept" });
}

/** What is left of a copy that is not defined any more, and what the ways on do to it. */
async function sayNeither(env: MoveEnv, row: OriginalRow): Promise<string> {
	return whatIsLeft(env, row).catch((error: unknown) => {
		if (away(error)) throw error;
		// the boxes answered for the machine: a list of disks that cannot be read must not take the whole notice with it
		env.log(
			`the disks of ${row.name} cannot be listed: ${error instanceof Error ? error.message : "unknown error"}`,
		);
		return `${row.name} is on neither box. Its original is kept on ${env.from.label}, but neod cannot list the disks right now, so it cannot say whether "Go back" can bring it back. Check the machine storage on both computers; neod looks again by itself`;
	});
}

async function whatIsLeft(env: MoveEnv, row: OriginalRow): Promise<string> {
	const [from, to] = [env.from.label, env.to.label];
	const { disks, age } = await copyLook(env, row, null);
	const left =
		disks.length === 0
			? ""
			: `. On ${to} ${disks.length === 1 ? "its disk" : "its disks"} ${clip(disks)} ${disks.length === 1 ? "is" : "are"} left${age === "newer" ? ", written since the move" : ""}: "Go back" deletes ${disks.length === 1 ? "it" : "them"}, "Settle this move" keeps ${disks.length === 1 ? "it" : "them"}`;
	for (const v of row.volumes)
		if (!(await volumeExists(env, env.from, v.pool, v.volume)))
			return `${row.name} is on neither box, and not every disk of its original is on ${from} any more, so neod cannot bring it back. "Settle this move" shows what is there${left}`;
	return `${row.name} is on neither box. Its original is kept on ${from}, and "Go back" in Machines brings it back${left}`;
}

/** The same while a box does not answer and the copy cannot be counted on (`MoveFacts.copyGone`). */
const maybeNeither = (env: MoveEnv, row: OriginalRow): string =>
	`A box does not answer now. The copy on ${env.to.label} was being deleted or is gone, so ${row.name} may be on neither box. neod looks again when the box answers; "Go back" in Machines then brings the original back if all its disks are still there`;

/** What Home says of a finished move whose machine no box defines, or may not define (null: one does, or nothing speaks against it). */
export async function onNeither(
	full: MoveEnv,
	row: OriginalRow,
): Promise<string | null> {
	const env = noWait(full);
	/** null: the box does not answer. */
	const look = (side: MoveSide): Promise<boolean | null> =>
		machineThere(env, side, row).then(
			(machine) => machine !== null,
			(error: unknown) => {
				if (away(error)) return null;
				throw error;
			},
		);
	const copy = await look(env.to);
	if (copy !== null) noteCopy(env, row.uuid, copy);
	const original = await look(env.from);
	if (copy || original) return null;
	if (copy === null || original === null)
		return env.originals.facts(row.uuid)?.copyGone
			? maybeNeither(env, row)
			: null;
	return sayNeither(env, row).catch((error: unknown) => {
		if (!away(error)) throw error;
		return maybeNeither(env, row);
	});
}

/** What Home says of a request that is not done (`MoveFacts.asked`), by what the boxes show now. Asks each box once. */
export async function sayAsked(
	full: MoveEnv,
	row: OriginalRow,
	asked: { what: "back" | "delete"; why: string },
): Promise<string> {
	const env = noWait(full);
	const { name } = row;
	const [from, to] = [env.from.label, env.to.label];
	const lead =
		asked.what === "back"
			? `You asked to go back to ${from}, and ${asked.why}. neod does not do it later by itself`
			: `You asked to delete the original on ${from}, and ${asked.why}. neod does not do it later by itself`;
	try {
		const target = await machineThere(env, env.to, row);
		noteCopy(env, row.uuid, target !== null);
		const original = await machineThere(env, env.from, row);
		if (!target && !original) return `${lead}. ${await sayNeither(env, row)}`;
		if (!target)
			return `${lead}. ${name} is not on ${to} any more. It is on ${from}. "Settle this move" ends the move and keeps what is left on ${to}`;
		if (asked.what === "delete")
			return `${lead}. ${name} is on ${to}. To delete the original, choose that again in Machines; "Settle this move" keeps it`;
		const facts = env.originals.facts(row.uuid);
		const now = await copyDisks(env, row, target);
		const { age } = await copyLook(env, row, target);
		const used =
			facts?.copyOff && !sameDisks(now, facts.copyOff)
				? " and was used since you asked"
				: "";
		const where =
			target.state === "running"
				? `runs on ${to}`
				: target.state === "stopped"
					? `is on ${to}, switched off`
					: `is on ${to} (${target.state})`;
		const which = {
			newer: `Its disks there were written since the move, so it is newer than the original`,
			same: `Its disks on ${to} were not written since the move`,
			unknown: `neod cannot tell which one is newer`,
		}[age];
		return `${lead}. Now ${name} ${where}${used}. ${which}. "Go back" in Machines deletes the one on ${to}; "Settle this move" keeps it there`;
	} catch (error) {
		if (!away(error)) throw error;
		return env.originals.facts(row.uuid)?.copyGone
			? `${lead}. ${maybeNeither(env, row)}`
			: `${lead}. A box does not answer now, so neod cannot tell what is there: it looks again when the box answers, and deletes nothing. "Settle this move" calls it off`;
	}
}

/**
 * Goes back: the machine on the target is shut down if it runs, deleted with its disks, and the original is defined again. What was
 * written on the target since the move is lost; the caller has asked for that. The original's disks must be there, or nothing is deleted.
 *
 * It is done now or not at all: when a box does not answer, the request is over and Home asks again (`askAgain`). Nobody can tell what
 * the owner does with the copy until the box is back.
 */
export async function goBack(
	env: MoveEnv,
	row: OriginalRow,
	opts: GoBackOptions = {},
): Promise<WentBack> {
	try {
		return await goBackNow(env, row, opts);
	} catch (error) {
		if (!away(error)) throw error;
		const why = await whyStopped(env, row, error);
		askAgain(env, row, "back", why);
		throw new NeoError(
			"UNAVAILABLE",
			`${row.name} did not go back: ${why}. neod does not do it later by itself: look at Home, and ask again when both boxes answer`,
		);
	}
}

export interface GoBackOptions {
	signal?: AbortSignal;
	waitMs?: number;
	/** Called once the copy is shut down and before anything of it is deleted: the job cannot be cancelled from here on. */
	beforeDelete?: () => void;
	/**
	 * Carried on after a restart of neod. Nobody is there to look, so it goes on only when the copy is off and its disks are as they were
	 * when neod had shut it down (`MoveFacts.copyOff`); otherwise the owner is asked.
	 */
	resumed?: boolean;
}

/** A going back that is carried on after a restart is not certain any more: the owner is asked, nothing was done. */
export class AskAgainError extends NeoError {}

async function goBackNow(
	env: MoveEnv,
	row: OriginalRow,
	opts: GoBackOptions,
): Promise<WentBack> {
	await assertOriginalCanReturn(env, row);
	let target = await machineThere(env, env.to, row);
	noteCopy(env, row.uuid, target !== null);
	let off = env.originals.facts(row.uuid)?.copyOff ?? null;
	if (opts.resumed) {
		const now = await copyDisks(env, row, target);
		const why =
			target && target.state !== "stopped"
				? `${row.name} ran on ${env.to.label} when neod was started again`
				: (target || Object.keys(now).length > 0) &&
						(!off || !sameDisks(now, off))
					? "neod was restarted and cannot rule out that the copy was used since"
					: null;
		if (why) {
			askAgain(env, row, "back", why);
			throw new AskAgainError(
				"CONFLICT",
				`${row.name} did not go back: ${why}`,
			);
		}
	}
	forgetChoice(env, row.uuid);
	env.originals.dropNote(row.uuid, "back");
	if (!opts.resumed) env.originals.setFacts(row.uuid, { copyOff: null });
	env.originals.update(row.uuid, { state: "going-back" });
	const copy = target !== null;
	let wasRunning = false;
	let kept: string | null = null;
	let apart: FirmwareElsewhere[] = [];
	const refused = (error: unknown): never => {
		if (!(error instanceof NeoError) || away(error)) throw error;
		const off = wasRunning && target?.state === "stopped";
		throw new NeoError(
			error.code,
			`${row.name} cannot go back: ${error.message}. Nothing was deleted, it stays on ${env.to.label}${off ? ", switched off" : ""}`.slice(
				0,
				500,
			),
		);
	};
	/**
	 * Deleting the copy takes its UEFI and TPM files with it: they are kept aside first, and nothing is deleted when that fails. Files
	 * that cannot be kept that way are not deleted: the copy is retired then, which a machine with snapshots does not allow.
	 */
	const secure = async (now: MachineDetail): Promise<void> => {
		apart = await notKept(env, row, now.name);
		if (apart.length === 0) kept = await keepBeforeDelete(env, row, now.name);
		else if (now.snapshotCount > 0)
			throw new NeoError(
				"CONFLICT",
				`it has snapshots on ${env.to.label}, and neod takes it out of libvirt there without deleting its UEFI and TPM files (${saidElsewhere(apart)}). Delete the snapshots first`,
			);
	};
	try {
		if (target) await assertCopyMayGo(env, row);
		if (target && target.state !== "stopped") {
			// known to be possible before the machine is shut down for it; done again when it is off, for what it writes until then
			await secure(target).catch(refused);
			wasRunning = target.state === "running";
			await shutDownClean(env, env.to, target.name, {
				signal: opts.signal,
				waitMs: opts.waitMs,
			});
			target = await machineThere(env, env.to, row);
		}
		opts.signal?.throwIfAborted();
		// Written down before the first deletion: what is deleted from here on, also after a restart, is the copy as it is now.
		if (!opts.resumed) {
			off = await copyDisks(env, row, target);
			env.originals.setFacts(row.uuid, { copyOff: off });
		}
		if (target) await secure(target).catch(refused);
		opts.beforeDelete?.();
	} catch (error) {
		// nothing was deleted, and the move stays as it was
		env.originals.update(row.uuid, { state: "kept" });
		throw error;
	}
	const noted = off ?? {};
	if (target) {
		const { name } = target;
		// before the first call: its answer can be lost
		noteCopy(env, row.uuid, false);
		await removeCopy(
			env,
			row,
			name,
			async (atOnce) =>
				Object.entries(await copyDisks(atOnce, row, target)).every(
					([key, seen]) => noted[key] === seen,
				),
			() =>
				apart.length > 0
					? env.to.vm.retire(name)
					: env.to.vm.deleteMachine(name, { deleteDisks: true, onlyOff: true }),
		).catch(async (error: unknown) => {
			// refused as a whole: the copy is as it was
			if (!away(error) && (await machineThere(env, env.to, row))) {
				noteCopy(env, row.uuid, true);
				env.originals.update(row.uuid, { state: "kept" });
				return refused(error);
			}
			throw error;
		});
		if (apart.length > 0) env.log(stayText(env, row.name, apart));
	}
	// Somebody removed the definition of the copy and left its files, and the first box lacks what was moved: the original comes back all
	// the same (nothing of these files is deleted), but it is told on Home, because nothing looks at this move any more.
	const lacks = copy ? null : await onlyOnTarget(env, row);
	await removeTargetVolumes(env, row, noted);
	const name = await defineOriginal(env, row, { autostart: lacks === null });
	env.originals.remove(row.uuid);
	if (lacks)
		env.originals.addNote({
			uuid: row.uuid,
			name,
			box: env.from.box,
			text: `${name} is back on ${env.from.label}, but ${env.from.label} ${lacks.says}. A start makes new, empty files. What is on ${env.to.label} may be the only copy: do not delete it, and do not move or restore ${name} to ${env.to.label} before you saved it`.slice(
				0,
				400,
			),
		});
	if (wasRunning) await startAgain(env, name);
	return {
		started: wasRunning,
		told: lacks !== null,
		kept,
		stay: apart.length > 0,
	};
}

/**
 * Deletes the original: its disks, once nothing holds them. Never while the machine is defined on its first box again (then it is no
 * original), never a disk a machine holds. The UEFI variables and the TPM state beside the retired definition stay in libvirt's folders
 * (see the report: no operation of the helper removes them).
 *
 * Like going back it is done now or not at all: when a box does not answer, or a restarted panel finds no copy on the other box any more,
 * the rest of the original stays and Home asks.
 */
export async function deleteOriginal(
	env: MoveEnv,
	row: OriginalRow,
): Promise<void> {
	try {
		await deleteOriginalNow(env, row);
	} catch (error) {
		if (!away(error)) throw error;
		// before the first disk nothing is open: the error is the whole answer
		if (env.originals.get(row.uuid)?.state !== "deleting") throw error;
		const why = await whyStopped(env, row, error);
		askAgain(env, row, "delete", why);
		throw new NeoError(
			"UNAVAILABLE",
			`The original of ${row.name} is not deleted, or not all of it: ${why}. neod does not do it later by itself; ask again when both boxes answer`,
		);
	}
}

async function deleteOriginalNow(
	env: MoveEnv,
	row: OriginalRow,
): Promise<void> {
	if (
		(await machineThere(env, env.from, row)) ||
		(await onSide(env, env.from, () => env.from.vm.get(row.name)))
	)
		throw new NeoError(
			"CONFLICT",
			`${row.name} is defined on ${env.from.label} again: it is not an original`,
		);
	// The original is the last copy when the machine on the other box is gone (the owner deleted it first): then it is not deleted. This
	// is asked of the box itself and by UUID (the copy may have been renamed). For a deletion that is carried on after a restart it is asked
	// again: the copy may have been deleted or lost since, and not every disk of the original need be gone.
	const there = (await machineThere(env, env.to, row)) !== null;
	noteCopy(env, row.uuid, there);
	if (!there) {
		if (row.state === "deleting") {
			const why = `the copy on ${env.to.label} was gone when neod went on with it`;
			askAgain(env, row, "delete", why);
			throw new AskAgainError(
				"CONFLICT",
				`The original of ${row.name} is not deleted: ${why}`,
			);
		}
		throw new NeoError(
			"CONFLICT",
			`${row.name} is not on ${env.to.label} any more, so its original on ${env.from.label} is the only copy and is kept. Go back to it if all its disks are still there, or keep it`,
		);
	}
	for (const v of row.volumes) {
		if (!(await volumeExists(env, env.from, v.pool, v.volume))) continue;
		const holders = await onSide(env, env.from, () =>
			env.from.vm.volumeHolders(v.pool as never, v.volume),
		);
		if (holders.length > 0)
			throw new NeoError(
				"CONFLICT",
				`${holders.join(", ")} uses the disk ${v.volume}, so the original cannot be deleted`,
			);
	}
	forgetChoice(env, row.uuid);
	env.originals.update(row.uuid, { state: "deleting" });
	for (const v of row.volumes)
		await onSide(env, env.from, () =>
			env.from.vm.deleteVolume(v.pool as never, v.volume),
		).catch((error: unknown) => {
			if (!(error instanceof NeoError && error.code === "NOT_FOUND"))
				throw error;
		});
	env.originals.remove(row.uuid);
}
