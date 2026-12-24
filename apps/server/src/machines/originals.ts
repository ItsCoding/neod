import {
	BoxId,
	FirmwareFingerprint,
	NeoError,
	type OriginalState,
	type OriginalView,
	type OriginalVolume,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/open.js";
import { machineOriginal, setting } from "../db/schema.js";

// The originals of the machines that were moved to another box (second box, phase 2, milestone 3).
//
// A move undefines the machine on its first box and keeps what libvirt keeps beside the definition: the disks, the UEFI variables and the
// TPM state. Nothing defines that machine there any more, so nothing that works out "who uses this volume" from the definitions can know the
// disks are in use. This row is what says so. It holds, for as long as it exists, the name, the UUID and the volumes of the original, and
// every code path that deletes or reuses volumes, names or UUIDs of a box asks here first (`isKept`, `nameReserved`). It also holds what
// is needed to define the machine on its first box again (`xml`), and how far a move got (`state`), so that a panel that was killed in the
// middle decides by the facts of both boxes (`move-recovery.ts`).

const Volumes = z.array(
	z.object({
		pool: z.string(),
		volume: z.string(),
		bytes: z.number().int().min(0),
	}),
);
const Created = z.array(z.object({ pool: z.string(), volume: z.string() }));

const NOTES_KEY = "box.move.notes";
const Notes = z.array(
	z.object({
		/**
		 * `off`: the recovery did not start a machine that ran. `ran`: a move was closed because the copy had run. `back`: going back
		 * was carried on after a restart of the panel and refused, so no job says why.
		 */
		kind: z.enum(["off", "ran", "back"]).default("off"),
		uuid: z.string(),
		name: z.string(),
		/** The box the machine is defined on and stopped. */
		box: z.string(),
		text: z.string().max(400),
	}),
);
/**
 * What Home says about a machine after a move. "Off, and why" is shown until it runs again or is gone; "it ran before the move was
 * finished" and "it did not go back" as long as the original of that move is there (the latter also goes when going back is asked for
 * again, or the move is settled).
 */
export type MoveNote = z.infer<typeof Notes>[number];

// What the move itself saw, beside the row (in the settings table, so that no migration is needed): what it copied from the first box and
// what the copy's disks looked like right after they were checked. Nothing is deleted on the strength of it alone; it tells a machine
// that never had UEFI or TPM files from one that lost them.
const FACTS_KEY = "box.move.firmware";
export const FirmwareKind = z.enum(["tpm", "nvram"]);
export type FirmwareKind = z.infer<typeof FirmwareKind>;
const Facts = z.object({
	/** SHA-256 by file of what was read on the first box for the stage (`{}`: it had none; null: not noted). */
	original: FirmwareFingerprint.nullable().default(null),
	/**
	 * The kinds the first box was found without, or with other files while nothing defined the original there: only the very files that
	 * were copied stand for them again.
	 */
	lost: z.array(FirmwareKind).default([]),
	/** Those of `lost` of which a copied file was missing or empty: what is there after a start is new and empty, never the newer state. */
	gone: z.array(FirmwareKind).default([]),
	/** The kinds that were as they were copied when neod defined the original again: what differs later is what a start wrote. */
	whole: z.array(FirmwareKind).default([]),
	/** The original never left the first box (the move ended before the retire), so its files there are its own, unless missing or empty. */
	stayed: z.boolean().default(false),
	/** Each disk of the copy (`pool/volume`) as it looked after it was read back (`volumeSeen`). */
	disks: z.record(z.string(), z.string()).default({}),
	/**
	 * The box the owner chose in "Settle this move" for the machine to be on, written down before the first step that cannot be taken
	 * back. While it is there, the recovery only carries out that choice or asks again; it takes the move no other way.
	 */
	chosen: BoxId.nullable().default(null),
	/**
	 * `original` was replaced by what the first box holds now (see `noteKeptOriginal`): what the move left on the target, staged
	 * or in place, is not what `original` says any more, so nothing tells that it is needless (`onlyOnTarget`).
	 */
	waiting: z.boolean().default(false),
	/**
	 * Something the owner asked for could not go on (a box did not answer, or neod cannot tell what happened since): neod does not do it
	 * later by itself. Home asks again until the owner asks for it anew or calls it off. `why` is a part of a sentence.
	 */
	asked: z
		.object({ what: z.enum(["back", "delete"]), why: z.string().max(200) })
		.nullable()
		.default(null),
	/**
	 * Going back: the disks of the copy (`pool/volume`) as they looked once it was off (null: it was not seen off). A panel that was
	 * restarted deletes only a copy whose disks still look like that.
	 */
	copyOff: z.record(z.string(), z.string()).nullable().default(null),
	/**
	 * Nobody can count on the copy any more: neod began to delete it (written down before), or looked and did not find it. False again
	 * once it is seen. While its box is away, nothing that relies on the copy is offered.
	 */
	copyGone: z.boolean().default(false),
	/**
	 * The state in which neod saw the original neither running nor off while its move was open (paused, crashed ...). Its disks may be
	 * in trouble, so only an original that runs ends the move from then on.
	 */
	troubled: z.string().max(40).nullable().default(null),
});
export type MoveFacts = z.infer<typeof Facts>;

export interface OriginalRow {
	uuid: string;
	name: string;
	fromBox: BoxId;
	toBox: BoxId;
	xml: string;
	volumes: OriginalVolume[];
	bytes: number;
	movedAt: number;
	state: OriginalState;
	jobId: string | null;
	/** The machine ran before the move: it is started again where it ends up (or where it comes back to). */
	startAfter: boolean;
	autostart: boolean;
	/** The volumes the move made on the target before the machine was defined there. */
	targetCreated: { pool: string; volume: string }[];
	/**
	 * The UEFI and TPM files the target held for this machine before the move staged its own (SHA-256 by file; `{}`: none). They are what a
	 * deleted original left there. The commit replaces exactly these, and an undo puts exactly these back.
	 */
	firmwareBefore: FirmwareFingerprint;
}

type Raw = typeof machineOriginal.$inferSelect;

const parse = <T>(schema: z.ZodType<T>, text: string, fallback: T): T => {
	try {
		const parsed = schema.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : fallback;
	} catch {
		return fallback;
	}
};

const toRow = (r: Raw): OriginalRow => ({
	uuid: r.uuid,
	name: r.name,
	fromBox: r.fromBox as BoxId,
	toBox: r.toBox as BoxId,
	xml: r.xml,
	volumes: parse(Volumes, r.volumes, []),
	bytes: r.bytes,
	movedAt: r.movedAt,
	state: r.state as OriginalState,
	jobId: r.jobId,
	startAfter: r.startAfter !== 0,
	autostart: r.autostart !== 0,
	targetCreated: parse(Created, r.targetCreated, []),
	firmwareBefore: parse(FirmwareFingerprint, r.firmwareBefore, {}),
});

export class OriginalStore {
	/**
	 * The moves some party of THIS process acts on now (the job, the recovery, a deletion of an original). The claim lives in memory on
	 * purpose: a panel that dies has no actor any more, and the recovery of the next one takes the move over.
	 */
	private readonly acting = new Set<string>();

	constructor(
		private readonly db: Db,
		private readonly clock: () => number = Date.now,
	) {}

	/**
	 * The one right to act on a move (to change what it did on a box, or its row). Exactly one party holds it at a time: the job from its
	 * first step until its undo is over, also after a cancel (a cancel only flips the job's row; the job goes on undoing); the recovery for
	 * one pass over the row; the deletion of an original. Returns how to let go, or null when somebody else acts on this move.
	 */
	claim(uuid: string): (() => void) | null {
		if (this.acting.has(uuid)) return null;
		this.acting.add(uuid);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.acting.delete(uuid);
		};
	}

	/** Whether a party of this process acts on the move now. */
	isActing(uuid: string): boolean {
		return this.acting.has(uuid);
	}

	/**
	 * Runs one write with `synchronous = FULL`: the database is in WAL mode with `NORMAL` (a commit may be lost to a power cut until the
	 * next checkpoint), and the facts the row holds (the definition of a machine that is about to leave its box, where the copy stands)
	 * must be on disk before anything depends on them. Only these writes pay for the sync; the setting of the database is not changed.
	 * One connection and a synchronous driver: nothing else runs on it while this does.
	 */
	private durably<T>(write: () => T): T {
		const client = this.db.$client;
		const before = client.pragma("synchronous", { simple: true });
		if (before === 2 || before === 3) return write();
		client.pragma("synchronous = FULL");
		try {
			return write();
		} finally {
			client.pragma(`synchronous = ${before}`);
		}
	}

	/** Writes the row of a move that starts. The name and the UUID are free (CONFLICT when a kept original has them). */
	begin(
		row: Omit<
			OriginalRow,
			"movedAt" | "state" | "targetCreated" | "firmwareBefore" | "xml"
		> &
			Partial<
				Pick<OriginalRow, "xml" | "state" | "targetCreated" | "firmwareBefore">
			>,
	): OriginalRow {
		if (this.byName(row.name) || this.get(row.uuid))
			throw new NeoError(
				"CONFLICT",
				`${row.name} has an original that was kept from an earlier move`,
			);
		// a panel that died between the two writes of `remove` may have left the notes of an earlier move
		this.dropFacts(row.uuid);
		const full: OriginalRow = {
			xml: "",
			state: "copying",
			targetCreated: [],
			firmwareBefore: {},
			...row,
			movedAt: this.clock(),
		};
		this.durably(() =>
			this.db
				.insert(machineOriginal)
				.values({
					uuid: full.uuid,
					name: full.name,
					fromBox: full.fromBox,
					toBox: full.toBox,
					xml: full.xml,
					volumes: JSON.stringify(full.volumes),
					bytes: full.bytes,
					movedAt: full.movedAt,
					state: full.state,
					jobId: full.jobId,
					startAfter: full.startAfter ? 1 : 0,
					autostart: full.autostart ? 1 : 0,
					targetCreated: JSON.stringify(full.targetCreated),
					firmwareBefore: JSON.stringify(full.firmwareBefore),
				})
				.run(),
		);
		return full;
	}

	update(
		uuid: string,
		patch: Partial<
			Pick<
				OriginalRow,
				| "xml"
				| "state"
				| "volumes"
				| "bytes"
				| "targetCreated"
				| "firmwareBefore"
				| "jobId"
				| "movedAt"
			>
		>,
	): void {
		this.durably(() =>
			this.db
				.update(machineOriginal)
				.set({
					...(patch.xml !== undefined ? { xml: patch.xml } : {}),
					...(patch.state !== undefined ? { state: patch.state } : {}),
					...(patch.volumes !== undefined
						? { volumes: JSON.stringify(patch.volumes) }
						: {}),
					...(patch.bytes !== undefined ? { bytes: patch.bytes } : {}),
					...(patch.targetCreated !== undefined
						? { targetCreated: JSON.stringify(patch.targetCreated) }
						: {}),
					...(patch.firmwareBefore !== undefined
						? { firmwareBefore: JSON.stringify(patch.firmwareBefore) }
						: {}),
					...(patch.jobId !== undefined ? { jobId: patch.jobId } : {}),
					...(patch.movedAt !== undefined ? { movedAt: patch.movedAt } : {}),
				})
				.where(eq(machineOriginal.uuid, uuid))
				.run(),
		);
	}

	get(uuid: string): OriginalRow | null {
		const r = this.db
			.select()
			.from(machineOriginal)
			.where(eq(machineOriginal.uuid, uuid))
			.get();
		return r ? toRow(r) : null;
	}

	byName(name: string): OriginalRow | null {
		const r = this.db
			.select()
			.from(machineOriginal)
			.where(eq(machineOriginal.name, name))
			.get();
		return r ? toRow(r) : null;
	}

	list(): OriginalRow[] {
		return this.db.select().from(machineOriginal).all().map(toRow);
	}

	remove(uuid: string): void {
		this.durably(() =>
			this.db
				.delete(machineOriginal)
				.where(eq(machineOriginal.uuid, uuid))
				.run(),
		);
		this.dropFacts(uuid);
	}

	/** What a move noted beside its row. */
	private dropFacts(uuid: string): void {
		const all = this.allFacts();
		if (all[uuid]) {
			delete all[uuid];
			this.writeSetting(FACTS_KEY, all);
		}
		this.dropNote(uuid, "ran");
		this.dropNote(uuid, "back");
	}

	private allFacts(): Record<string, MoveFacts> {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, FACTS_KEY))
			.get();
		// entry by entry: one that cannot be read must not take the notes of every other machine with it
		const entries = z.record(z.string(), z.unknown()).safeParse(row?.value);
		return Object.fromEntries(
			Object.entries(entries.success ? entries.data : {}).flatMap(
				([uuid, value]) => {
					const parsed = Facts.safeParse(value);
					return parsed.success ? [[uuid, parsed.data]] : [];
				},
			),
		);
	}

	/** What the move noted (see `Facts`); null for a move that noted nothing. */
	facts(uuid: string): MoveFacts | null {
		return this.allFacts()[uuid] ?? null;
	}

	setFacts(uuid: string, patch: Partial<MoveFacts>): void {
		const all = this.allFacts();
		all[uuid] = Facts.parse({ ...all[uuid], ...patch });
		this.writeSetting(FACTS_KEY, all);
	}

	/**
	 * Whether this volume of this box is a disk of an original that is kept (or of a move that is under way): it is held by no
	 * definition, and nothing may delete it, overwrite it or hand its name out again. Every deleter asks this before it deletes by "no machine
	 * holds it".
	 */
	isKept(box: BoxId, pool: string, volume: string): boolean {
		return this.list().some(
			(r) =>
				r.fromBox === box &&
				r.volumes.some((v) => v.pool === pool && v.volume === volume),
		);
	}

	/** Whether a machine name or UUID belongs to a kept original (its name stays reserved). */
	nameReserved(name: string): boolean {
		return this.byName(name) !== null;
	}

	uuidReserved(uuid: string): boolean {
		return this.get(uuid) !== null;
	}

	/**
	 * The notes the recovery leaves on Home for a machine it did not start (it ran before the move, and nobody can tell what the owner
	 * did meanwhile). They are kept in the settings table, because the row of the move is gone when the note is needed.
	 */
	notes(): MoveNote[] {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, NOTES_KEY))
			.get();
		const parsed = Notes.safeParse(row?.value);
		return parsed.success ? parsed.data : [];
	}

	private writeSetting(key: string, value: unknown): void {
		const at = this.clock();
		this.durably(() =>
			this.db
				.insert(setting)
				.values({ key, value, updatedAt: at })
				.onConflictDoUpdate({
					target: setting.key,
					set: { value, updatedAt: at },
				})
				.run(),
		);
	}

	private writeNotes(notes: MoveNote[]): void {
		this.writeSetting(NOTES_KEY, notes);
	}

	addNote(note: z.input<typeof Notes>[number]): void {
		const added = { kind: "off" as const, ...note };
		this.writeNotes([
			...this.notes().filter(
				(n) => n.uuid !== added.uuid || n.kind !== added.kind,
			),
			added,
		]);
	}

	dropNote(uuid: string, kind: MoveNote["kind"] = "off"): void {
		const rest = this.notes().filter((n) => n.uuid !== uuid || n.kind !== kind);
		if (rest.length !== this.notes().length) this.writeNotes(rest);
	}

	/** What the machines list and the Disk app show: the originals, with what can be done to each. */
	views(): OriginalView[] {
		return this.list().map((r) => ({
			uuid: r.uuid,
			name: r.name,
			fromBox: r.fromBox,
			toBox: r.toBox,
			state: r.state,
			movedAt: r.movedAt,
			bytes: r.bytes,
			volumes: r.volumes,
			canGoBack: r.state === "kept",
			canDelete: r.state === "kept",
		}));
	}
}
