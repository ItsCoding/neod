import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
	ComposeModel,
	ContainerRecord,
	DockerDriver,
	DockerFollow,
	HelperClient,
	VolumeRecord,
} from "@neo/host";
import {
	type MoveStackDataInput,
	NeoError,
	ServiceName,
	StackDataId,
	StackDataKind,
	StackDataPlace,
	StackId,
	StackName,
} from "@neo/shared";
import { z } from "zod";
import { roomProblem, type SpaceDeps } from "../../backups/space.js";
import type { Db } from "../../db/open.js";
import type { DataDisks } from "../../disk/data-disks/service.js";
import { DataDiskStore } from "../../disk/data-disks/store.js";
import type { StackDataMoveParams } from "../../jobs/kinds/stack-data-move.js";
import { MoveNotes } from "../../jobs/move-notes.js";
import type { JobService } from "../../jobs/service.js";
import { placeNameOf } from "../../machines/places.js";
import { messageOf } from "../../message-of.js";
import { parseMountinfo } from "../../mountinfo.js";
import { applyStack } from "../apply.js";
import { isElsewhere } from "../boxes.js";
import { busyText } from "../busy.js";
import { sha256Hex, writeFileAtomic } from "../compose-file.js";
import { isInside, type StackLayout } from "../layout.js";
import { lifecycleInput } from "../lifecycle-input.js";
import { readNeoMounts } from "../mounts.js";
import type { StackService } from "../service.js";
import type { StackRow } from "../store.js";
import {
	CopyRefused,
	type CopyRun,
	type DataCopier,
	type DataEnd,
} from "./copier.js";
import {
	type DataOf,
	type DataPiece,
	dataOf,
	dataSourceOf,
	lookAtFolder,
	pieceName,
} from "./items.js";
import { type PlacedData, placeData } from "./override.js";
import {
	newOldId,
	type OldRow,
	type OnDisk,
	type PlacedRow,
	StackDataStore,
} from "./store.js";
import { folderThere, isRight } from "./volumes.js";

// Moving the data of an app to another place of this server. The job (jobs/kinds/stack-data-move.ts) stops the app, copies, compares and
// switches; what may be moved, and how a move that failed or was cut off ends, is decided here.
//
// What settles a cut at any point is what Docker's containers of the app have mounted. Before the switch the old place counts. For the
// switch every container is made anew first, and none is started: until the last old one is gone an old one may still be started by
// Docker itself after a power cut, never a new one; from then on there are only new ones. So no two of them ever run on two copies, and
// one that runs on the new copy runs on a whole one. The old copy is never written, moved or removed here.
//
// Once the app may have written to its new place it never goes back to the older copy. Only the job itself goes back, and only when the two
// are still the same. A disk that is away ends no move halfway: the app is handed to the storage gate (`nas-watch.ts`), which starts it
// when the disk is back, and it can be stopped, deleted and restored meanwhile.

const RETRY_MS = 60_000;
/** How long the app is watched after it came up: one that falls over at once is not up. */
const WATCH_MS = 8_000;
/** How long an app may take to come up; a large one with a database needs minutes. */
const WAIT_MS = 5 * 60_000;
/** One that is down or unwell this long meanwhile has not come up. */
const DOWN_MS = 30_000;
const POLL_MS = 1_000;
/** What Compose gets in all to start the app again. */
const UP_MS = 10 * 60_000;
/** A move that cannot be settled is tried this often, a minute apart. Then it is ended where it is: it must not hold the app for ever. */
const SETTLE_TRIES = 5;

const End = z.object({
	place: StackDataPlace,
	/** The id of the data disk; null on the system disk. */
	disk: z.string().nullable(),
	/** The Docker volume; null for a folder in the stack's folder. */
	volume: z.string().nullable(),
	/** The folder on a data disk, or the one in the stack's folder; null for a volume Docker keeps itself. */
	path: z.string().nullable(),
});
export type End = z.infer<typeof End>;

const MoveItem = z.object({
	id: StackDataId,
	kind: StackDataKind,
	key: z.string(),
	from: End,
	/** Null until its name is chosen; `made`: from then on it is this move's own. */
	to: End.extend({ made: z.boolean() }).nullable(),
	bytes: z.number().nonnegative(),
	/** There was something to copy; false for a folder or volume Docker had not made yet. */
	there: z.boolean(),
	/** Its copy was compared to the end: it is as whole as the one it was made from. */
	whole: z.boolean(),
	/** When Docker made the volume its copy was compared in, for one Docker keeps itself: another one of that name is empty. */
	born: z.number().nullable(),
	/** The services that have it. */
	services: z.array(z.string()).default([]),
});
export type MoveItem = z.infer<typeof MoveItem>;

export const DataMoveNote = z.object({
	jobId: z.string(),
	stackId: StackId,
	stack: StackName,
	to: StackDataPlace,
	/** The id of the disk it goes to; null for the system disk. */
	toDisk: z.string().nullable(),
	/** Everything moves, and what the app gets later goes there too. */
	all: z.boolean(),
	/** The app ran and was stopped for this: it is to run again. */
	start: z.boolean(),
	/**
	 * Written before the app starts on its new place. From then on the new copy may hold what the app wrote last, so the app stays on it
	 * unless it was looked at and is still the same as the old one.
	 */
	ran: z.boolean().default(false),
	/** The containers made for the new place, as they were before that start. One of them that is gone may have run. */
	fresh: z.array(z.string()).default([]),
	/** The override names the new places, or is about to. */
	switched: z.boolean(),
	/** Phase `back`: the containers as they were when neod knew that nothing had been written to the new copies. */
	seen: z.array(z.object({ id: z.string(), startedAt: z.number().nullable() })),
	/**
	 * The containers as they were when the app was off and nothing was copied yet, with Docker's own start times. One on the old place that
	 * started since has written there. Null in a note of a version that did not write it down.
	 */
	rest: z
		.array(z.object({ id: z.string(), startedAt: z.number().nullable() }))
		.nullable()
		.default(null),
	/** Nobody can tell whether the app wrote to the copy it does not use, so that one may be the newer one. */
	unsure: z.boolean().default(false),
	/** The owner chose this older copy, for the disk with the newer one is away (`useOther`). */
	chosen: z.boolean().default(false),
	/** What ran, and whether it was well. */
	before: z.array(z.object({ service: z.string(), well: z.boolean() })),
	/** `back`: decided, the app goes back to its old place. `clean`: the app is settled, only an unfinished copy is still to be removed. */
	phase: z.enum(["copy", "switch", "back", "clean"]),
	items: z.array(MoveItem),
	/** The hash of the override that was written for the new place. */
	override: z.string().nullable(),
	since: z.number(),
});
export type DataMoveNote = z.infer<typeof DataMoveNote>;

/**
 * THE RULE about the copies of a move: from the moment the switch is noted neod deletes none by itself, whatever happens then; before it,
 * only one whose comparison never came to its end. `DataMoves.putDown` is the one place where a move lets go of a copy, and it asks this.
 * Everything else goes on the list of old copies, and only the owner deletes from there (`service.ts`).
 */
export const mayRemove = (
	note: Pick<DataMoveNote, "switched">,
	item: Pick<MoveItem, "whole">,
): boolean => !note.switched && !item.whole;

/** What can be told of a note another version of neod wrote. */
const LooseEnd = End.extend({ disk: End.shape.disk.default(null) });
const LooseItem = z.object({
	id: MoveItem.shape.id,
	kind: MoveItem.shape.kind,
	key: MoveItem.shape.key,
	from: LooseEnd,
	to: LooseEnd,
});
type LooseItem = z.infer<typeof LooseItem>;

/** A copy a move leaves behind, and what is known of it. */
export type LeftCopy = Pick<MoveItem, "id" | "kind" | "key"> & {
	end: End;
	bytes: number | null;
	why: OldRow["why"];
	ran?: OldRow["ran"];
	/** Left out: not known. */
	whole?: boolean;
};

export interface DataMovesDeps {
	/** Tests only: whether a folder is on its data disk. */
	onDisk?: typeof folderThere;
	db: Db;
	clock: () => number;
	stacks: StackService;
	docker: DockerDriver;
	helper: Pick<HelperClient, "call">;
	jobs: JobService;
	copier: DataCopier;
	disks: () => DataDisks | undefined;
	space: SpaceDeps;
	/** Docker's own folder, where its volumes lie. */
	dockerRoot: string;
	/** The app's data has another volume now: what is kept by the volume's name follows. `from` is null for a folder. */
	moved?: (stackId: string, items: MovedVolume[]) => void;
	/** The app is to run and waits for a disk: it is started when that is back. */
	waits: (row: StackRow) => void;
	/** What is mounted on this server (`/proc/self/mountinfo`). */
	mountinfo?: () => Promise<string>;
	/** What the owner reads later in Activity. */
	say: (stack: string, message: string) => void;
	onError: (what: string, error: unknown) => void;
	/** Tests: how long the app is watched after it came up. */
	watchMs?: number;
	/** Tests: how long it may take to come up. */
	waitMs?: number;
}

export interface MovedVolume {
	from: string | null;
	to: string;
}

const conflict = (message: string) => new NeoError("CONFLICT", message);
export const SETTLING =
	"An earlier move of this app's data is still being settled. Try again in a minute";

export const OPEN_MOVE =
	"A move of this app's data was not finished, and this version of neod cannot read how far it got. End the open move on its Storage tab first";

/** The owner ended the move while its copies were compared again (`endOpen`). */
const ENDED = new NeoError("CONFLICT", "The move was ended");

/** How often a comparison after a cut is begun anew when something ended it, before that counts as "cannot be compared". */
const COMPARE_TRIES = 3;
/** One of those. It is no try of the settling itself: at the end of those the app would stay where it is. */
class ComparisonCut extends NeoError {}

/** A comparison after a cut, for the Storage tab and for who ends the move. */
interface Comparing {
	stackId: string;
	percent: number | null;
	/** Stops it. Answers once it is decided which place the app gets. */
	end(): Promise<{ uses: StackDataPlace[]; listed: StackDataPlace[] }>;
}

type Compared = "same" | "different" | "failed" | "open" | "ended";

/** The end of a sentence about what the owner can do while a move is still tried. */
const GOES_ON = `. neod tries again every minute, ${SETTLE_TRIES} times in all, and goes on once that is done`;

/** Whether this is the volume a copy is in: the one for its folder, or the one Docker keeps itself that the copy was compared in. */
const isCopy = (
	volume: VolumeRecord,
	project: string,
	path: string | null,
	born: number | null,
) =>
	isRight(volume, { path, project }) &&
	(path !== null || born === null || volume.createdAt === born);
/** Whether a copy a move made has all there was. */
const isWhole = (i: Pick<MoveItem, "whole" | "there">) => i.whole || !i.there;
const runs = (c: ContainerRecord) =>
	c.state === "running" || c.state === "restarting";
type Rest = readonly Pick<ContainerRecord, "id" | "startedAt">[];
/** Whether it runs, or did since it was noted so. By Docker's own times alone: the clock may jump at a start of the server. */
export const startedSince = (c: ContainerRecord, rest: Rest): boolean =>
	runs(c) ||
	(c.startedAt !== null &&
		!rest.some((r) => r.id === c.id && r.startedAt === c.startedAt));
const well = (c: ContainerRecord) =>
	c.state === "running" && c.health !== "unhealthy" && c.health !== "starting";

export const dataEnd = (end: End): DataEnd =>
	end.path !== null
		? { type: "bind", source: end.path }
		: { type: "volume", source: end.volume ?? "" };

/** Whether a container has this end mounted. */
export const hasMounted = (c: ContainerRecord, end: End): boolean => {
	if (c.mounts === undefined)
		throw new NeoError(
			"UNAVAILABLE",
			`Docker does not say what ${c.name} has mounted`,
		);
	return c.mounts.some((m) =>
		end.volume !== null
			? m.volume === end.volume
			: m.type === "bind" && m.source === end.path,
	);
};

/** What an app's data is and where each piece lies, as the app runs now. */
export interface Situation {
	row: StackRow;
	layout: StackLayout;
	model: ComposeModel;
	found: DataOf;
	pieces: { piece: DataPiece; at: End; row: PlacedRow | null }[];
	/** Changes with the model, the override, the draft, the revision and the places. */
	print: string;
}

export class DataMoves {
	readonly notes: MoveNotes<DataMoveNote>;
	readonly store: StackDataStore;
	/** The moves a job of this process works on or puts back. */
	readonly working = new Set<string>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private settling = false;
	/** How often a move could not be settled since neod started. */
	private readonly failed = new Map<string, number>();
	private readonly diskRows: DataDiskStore;
	/** By the id of the move. */
	private readonly comparing = new Map<string, Comparing>();
	/** How often the comparison of a move was ended by something else. */
	private readonly comparisonsCut = new Map<string, number>();

	constructor(readonly deps: DataMovesDeps) {
		this.notes = new MoveNotes(
			deps.db,
			deps.clock,
			"stacks.data_moves",
			DataMoveNote,
		);
		this.store = new StackDataStore(deps.db);
		this.diskRows = new DataDiskStore(deps.db);
	}

	nameOf(place: StackDataPlace, disk = this.store.diskAt(place)): string {
		// the name at that place now is another disk's
		const now = this.store.diskAt(place);
		if (now !== null && disk !== now)
			return `the disk that was at ${place} before`;
		// the owner's name is in the database: right after a start nobody has looked at the disks yet
		const row = place === "system" ? null : this.diskRows.get(place);
		return row?.name ?? placeNameOf(place, this.deps.disks());
	}

	/** A move of this app that is not settled: nothing else may start, stop or change it. */
	openFor(stackId: string): DataMoveNote | null {
		return (
			this.notes
				.list()
				.find((n) => n.stackId === stackId && n.phase !== "clean") ?? null
		);
	}

	private unreadable(stackId: string): Record<string, unknown>[] {
		return this.notes.unreadable().filter((n) => n.stackId === stackId);
	}

	/**
	 * Why no copy of this app is moved or deleted now, or null. A note another version of neod wrote stops only that: the app itself can be
	 * started, stopped, deployed, restored and deleted.
	 */
	unsettled(stackId: string): string | null {
		const open = this.openFor(stackId);
		if (open)
			return this.comparisonOf(stackId)
				? `A move of the data of ${open.stack} was cut off, and neod compares both copies once more. ${open.stack} stays off until that is done, or until you end the move on its Storage tab`
				: SETTLING;
		return this.unreadable(stackId).length > 0 ? OPEN_MOVE : null;
	}

	/** How far the comparison after a cut is; null when there is none. */
	comparisonOf(stackId: string): { percent: number | null } | null {
		for (const c of this.comparing.values())
			if (c.stackId === stackId) return { percent: c.percent };
		return null;
	}

	/** The apps with a move that is not settled. `held`: something works on it this moment; else the app may still be deleted. */
	open(): { stack: string; since: number; held: boolean }[] {
		return this.notes
			.list()
			.filter((n) => n.phase !== "clean")
			.map((n) => ({
				stack: n.stack,
				since: n.since,
				held: this.working.has(n.jobId),
			}));
	}

	private looseItems(note: Record<string, unknown>): LooseItem[] {
		return (Array.isArray(note.items) ? note.items : []).flatMap((value) => {
			const item = LooseItem.safeParse(value);
			return item.success ? [item.data] : [];
		});
	}

	/** The app is deleted: its moves are over. Answers with the copies they had made. */
	letGo(stackId: string): LeftCopy[] {
		const left: LeftCopy[] = [];
		for (const note of this.notes.list())
			if (note.stackId === stackId) {
				for (const i of note.items) {
					if (!i.to?.made) continue;
					// after the switch nobody has looked whether the app wrote there
					const why = note.switched
						? "tried"
						: i.whole
							? "unused"
							: "unfinished";
					left.push({
						...i,
						end: i.to,
						bytes: i.there ? i.bytes : null,
						why,
						whole: isWhole(i),
					});
				}
				this.notes.drop(note.jobId);
			}
		for (const note of this.unreadable(stackId)) {
			for (const i of this.looseItems(note))
				left.push({ ...i, end: i.to, bytes: null, why: "tried" });
			this.dropRaw(note);
		}
		const used = this.store.allRows();
		return left.filter((x) => !used.some((r) => r.volume === x.end.volume));
	}

	private dropRaw(note: Record<string, unknown>): void {
		if (typeof note.jobId === "string") this.notes.drop(note.jobId);
	}

	/**
	 * The owner ends a move nothing works on. Nothing is deleted and no container is touched: the app keeps the place its containers have
	 * now, for a start by hand would run them there. Where they do not tell, it is the new one when the app ran on it, else the one the
	 * override names. The other one goes on the list, with what is known of where the app ran. While both copies are compared after a cut that
	 * is stopped, and the app goes back to its old place, where nothing can be missing; `settle` sees to that.
	 */
	async endOpen(
		row: StackRow,
	): Promise<{ uses: StackDataPlace[]; listed: StackDataPlace[] }> {
		const busy = this.deps.stacks.busyByName().get(row.name);
		if (busy?.jobId) throw conflict(busyText(busy.op));
		const note = this.openFor(row.id);
		const raw = this.unreadable(row.id);
		if (!note && raw.length === 0)
			throw conflict(`There is no open move of the data of ${row.name}`);
		if (!note) return this.end(row, note, raw);
		const comparing = this.comparing.get(note.jobId);
		if (comparing) return comparing.end();
		if (this.working.has(note.jobId)) throw conflict(busyText("data-move"));
		// while Docker is asked nothing else settles it, which would write the note again
		this.working.add(note.jobId);
		try {
			return await this.end(row, note, raw);
		} finally {
			this.working.delete(note.jobId);
		}
	}

	private async end(
		row: StackRow,
		note: DataMoveNote | null,
		raw: Record<string, unknown>[],
	): Promise<{ uses: StackDataPlace[]; listed: StackDataPlace[] }> {
		const containers = await this.containers(row.name);
		const layout = this.deps.stacks.layoutOf(row);
		const items: LooseItem[] = [
			...(note?.items ?? []).flatMap((i) => (i.to ? [{ ...i, to: i.to }] : [])),
			...raw.flatMap((n) => this.looseItems(n)),
		].filter(({ to }) => to.volume !== null);
		const on = (which: "from" | "to") =>
			items.some((i) => containers.some((c) => hasMounted(c, i[which])));
		const named = () => {
			const text = existsSync(layout.override)
				? readFileSync(layout.override, "utf8")
				: "";
			return items.some((i) => text.includes(i.to.volume ?? "-"));
		};
		const ran = note ? this.ranThere(note, containers) : "no";
		const wrote =
			note !== null && !note.chosen && this.wroteOld(note, containers);
		// on another volume by that name it did not run on the copy; and when it ran on both, or may have, neither is known to be the newer one
		const known =
			ran === "yes" &&
			note &&
			!wrote &&
			!note.unsure &&
			note.rest !== null &&
			(await this.wrongVolumes(note)).length === 0;
		const isNew =
			on("to") !== on("from")
				? on("to")
				: (note?.phase === "switch" && ran !== "no") || (!wrote && named());
		if (items.length > 0) {
			// what a later start reads has to say the same as the rows
			if (isNew && !named()) {
				if (!existsSync(layout.override)) this.putOverrideBack(layout);
				const at = this.situation(row);
				if (at) this.writeOverride(layout, this.newOverride(at, { items }));
			} else if (!isNew && named()) this.putOverrideBack(layout);
		}
		const listed = new Set<StackDataPlace>();
		this.store.together(() => {
			for (const i of items) {
				if (isNew)
					this.store.put({
						stackId: row.id,
						item: i.id,
						kind: i.kind,
						key: i.key,
						place: i.to.place,
						disk: i.to.disk,
						volume: i.to.volume,
						path: i.to.path,
						at: this.deps.clock(),
					});
				const end = isNew ? i.from : i.to;
				const half = !isNew && "whole" in i && i.whole === false;
				const move = note?.items.find((x) => x.id === i.id);
				const whole = move && isWhole(move);
				this.list(row, {
					id: i.id,
					kind: i.kind,
					key: i.key,
					end,
					bytes: null,
					why: half ? "unfinished" : "tried",
					ran: known && whole ? (isNew ? "inUse" : "here") : null,
					// the old place has the app's own data
					...(move ? { whole: isNew || whole } : {}),
				});
				listed.add(end.place);
			}
			if (note) this.notes.drop(note.jobId);
			for (const n of raw) this.dropRaw(n);
		});
		this.dropSaved(layout);
		this.deps.stacks.touch(row.name);
		const uses = this.situation(row)?.pieces.map((p) => p.at.place) ?? [];
		return { uses: [...new Set(uses)], listed: [...listed] };
	}

	/** Puts a copy on the list of old ones, once. */
	private list(app: { id: string; name: string }, left: LeftCopy): void {
		const { id, kind, key, end, bytes, why, ran = null, whole = null } = left;
		const { place, disk, volume, path } = end;
		if (
			this.store
				.olds()
				.some(
					(o) =>
						o.volume === volume &&
						o.path === path &&
						o.place === place &&
						o.disk === disk,
				)
		)
			return;
		this.store.putOld({
			id: newOldId(),
			stackId: app.id,
			stackName: app.name,
			item: id,
			kind,
			key,
			place,
			disk,
			volume,
			path,
			bytes,
			at: this.deps.clock(),
			why,
			ran,
			whole,
		});
	}

	/** The apps whose data is on its way to or from the disk at this place. What is only still to be cleaned up holds no disk. */
	usersOf(place: StackDataPlace): string[] {
		const disk = this.store.diskAt(place);
		const here = (end: OnDisk) =>
			end.place === place && (disk ?? end.disk) === end.disk;
		return this.notes
			.list()
			.filter(
				(n) =>
					(n.phase !== "clean" || this.working.has(n.jobId)) &&
					(here({ place: n.to, disk: n.toDisk }) ||
						n.items.some((item) => here(item.from))),
			)
			.map((n) => `stack ${n.stack}`);
	}

	/** This place with the disk that is there now. */
	here(place: StackDataPlace): OnDisk {
		return { place, disk: this.store.diskAt(place) };
	}

	/** Whether neod has this very disk at its place, connected or not. */
	knows(at: OnDisk): boolean {
		return this.store.notHere(at) === null;
	}

	// ---- how things are ----

	/** Null for an app that was never deployed: it has no data yet that neod knows of. */
	situation(row: StackRow): Situation | null {
		const layout = this.deps.stacks.layoutOf(row);
		if (row.deployedRev === null || !existsSync(layout.frozen)) return null;
		const text = readFileSync(layout.frozen, "utf8");
		const override = existsSync(layout.override)
			? readFileSync(layout.override, "utf8")
			: "";
		const model = JSON.parse(text) as ComposeModel;
		const found = dataOf(
			{ ...model, name: row.name },
			dataSourceOf(
				row,
				layout,
				this.deps.stacks.ownsProjectDir(row),
				readNeoMounts(this.deps.db, row.id),
				this.store.placedItems(row.id),
			),
		);
		const rows = this.store.rows(row.id);
		const place = this.store.place(row.id);
		// what neod has placed and the file does not name now: still the app's, and moved with the rest
		const unused = rows
			.filter(
				(r) =>
					r.volume !== null &&
					!found.pieces.some((p) => p.id === r.item) &&
					!found.fixed.some(
						(f) => f.kind === r.kind && f.name === pieceName(r),
					),
			)
			.map(
				(r): DataPiece => ({
					id: r.item,
					kind: r.kind,
					key: r.key,
					uses: [],
					volume: null,
					source: null,
				}),
			);
		const pieces = [...found.pieces, ...unused].map((piece) => {
			const placed = rows.find((r) => r.item === piece.id) ?? null;
			return {
				piece,
				row: placed,
				at:
					placed && placed.volume !== null
						? {
								place: placed.place,
								disk: placed.disk,
								volume: placed.volume,
								path: placed.path,
							}
						: {
								place: "system" as const,
								disk: null,
								volume: piece.volume,
								path: piece.source,
							},
			};
		});
		return {
			row,
			layout,
			model,
			found,
			pieces,
			print: sha256Hex(
				JSON.stringify([
					text,
					override,
					row.deployedRev,
					row.draftSha256,
					place,
					rows,
				]),
			),
		};
	}

	/** Whether this folder on a data disk is there; null when that cannot be told. */
	onDisk(path: string): Promise<boolean | null> {
		return (this.deps.onDisk ?? folderThere)(path);
	}

	folderThere(path: string): boolean {
		return lookAtFolder(path) === "folder";
	}

	/** Where the files of an end lie on this server. */
	private pathOf(end: End): string {
		if (end.path !== null) return end.path;
		let root = this.deps.dockerRoot;
		try {
			root = realpathSync(root);
		} catch {
			// Docker's folder is closed to neod, or there is none on a test's machine
		}
		return join(root, "volumes", end.volume ?? "", "_data");
	}

	/**
	 * Refuses data with something else mounted in it (a share, another disk). A container of neod sees only the folder it is given, so
	 * neither a copy nor a comparison would notice what is missing, and to remove such a folder could take the mount with it.
	 */
	async refuseMounts(
		ends: readonly { name: string; end: End }[],
	): Promise<void> {
		const text = await (this.deps.mountinfo?.() ??
			readFile("/proc/self/mountinfo", "utf8"));
		const points = parseMountinfo(text).map((m) => m.mountPoint);
		for (const { name, end } of ends) {
			const path = this.pathOf(end);
			const hit = points.find((p) => p === path || p.startsWith(`${path}/`));
			if (hit)
				throw conflict(
					`Something else is mounted in ${name}: ${hit}. neod does not touch data with another mount in it. Unmount it, or mount it outside of the app's data`,
				);
		}
	}

	/** Makes the places ready; one whose disk is away is refused with the disk's name. */
	async ready(places: Iterable<OnDisk>): Promise<void> {
		for (const at of places) {
			const { place } = at;
			if (place === "system") continue;
			const other = this.store.notHere(at);
			if (other) throw new NeoError("UNAVAILABLE", other);
			const disks = this.deps.disks();
			if (!disks)
				throw new NeoError(
					"UNAVAILABLE",
					"The data disks are not looked at yet",
				);
			await disks.ensureMounted(place);
		}
	}

	async awayText(places: OnDisk[]): Promise<string | null> {
		// right after a start nothing is known of any disk: that is no answer
		if (!this.deps.disks() && places.some((p) => p.place !== "system"))
			await this.ready(places);
		try {
			await this.ready(places);
			return null;
		} catch (error) {
			return messageOf(error);
		}
	}

	containers(stack: string): Promise<ContainerRecord[]> {
		return this.deps.docker.containers({ project: stack, all: true });
	}

	/**
	 * Who besides the app has one of these ends: a container of anybody else, or the files of another app. One that only reads a folder
	 * further up (a monitor that sees the whole disk) does not count. `own`: the app's own containers count as well.
	 */
	async others(
		row: Pick<StackRow, "id" | "name">,
		ends: readonly End[],
		own = false,
	): Promise<string | null> {
		const meets = (source: string, writes: boolean) =>
			ends.some(
				({ path }) =>
					path !== null &&
					(isInside(path, source) || (writes && isInside(source, path))),
			);
		const isEnd = (volume: string) => ends.some((e) => e.volume === volume);
		for (const c of await this.deps.docker.containers({ all: true })) {
			if (!own && c.project === row.name) continue;
			for (const m of c.mounts ?? [])
				if (
					m.volume !== null
						? isEnd(m.volume)
						: m.type === "bind" && meets(m.source, m.rw)
				)
					return `the container ${c.name}`;
		}
		for (const other of this.deps.stacks.store.list()) {
			if (other.id === row.id || isElsewhere(other)) continue;
			const file = this.deps.stacks.layoutOf(other).frozen;
			if (!existsSync(file)) continue;
			const model = JSON.parse(readFileSync(file, "utf8")) as ComposeModel;
			const names = Object.entries(model.volumes ?? {}).map(([key, def]) => {
				const name = (def as { name?: unknown } | null)?.name;
				return typeof name === "string" ? name : `${other.name}_${key}`;
			});
			const binds = Object.values(model.services).flatMap((s) =>
				(Array.isArray(s.volumes) ? s.volumes : []).filter(
					(v) => v?.type === "bind" && typeof v.source === "string",
				),
			);
			if (
				names.some(isEnd) ||
				binds.some((v) => meets(v.source, v.read_only !== true))
			)
				return `the app ${other.name}`;
		}
		return null;
	}

	/** Why `bytes` more do not fit at a place, or null. */
	room(place: StackDataPlace, bytes: number): Promise<string | null> {
		return roomProblem(
			this.deps.space,
			place === "system" ? this.deps.dockerRoot : `/srv/disks/${place}`,
			bytes,
		);
	}

	// ---- the start ----

	/** What is to move: what is not at the place yet, or the pieces that were named. */
	private wanted(at: Situation, input: MoveStackDataInput) {
		const unknown = input.items?.find(
			(id) => !at.pieces.some((p) => p.piece.id === id),
		);
		if (unknown)
			throw new NeoError(
				"NOT_FOUND",
				`${at.row.name} has no such data now. Reload the page`,
			);
		return at.pieces.filter(
			(p) =>
				(input.items === undefined || input.items.includes(p.piece.id)) &&
				// one on the disk that was there before is not there: it is refused with the reason
				(p.at.place !== input.to || !this.knows(p.at)),
		);
	}

	/**
	 * Starts the job, or answers null when there was nothing to copy (the app is not deployed yet, or has no data that is not there):
	 * then only the place for later data is changed. Everything that can be refused is refused before anything has changed.
	 */
	async move(
		input: MoveStackDataInput,
	): Promise<{ jobId: string | null; from: StackDataPlace[] }> {
		const { stacks, jobs } = this.deps;
		return stacks.queue.run(
			`stack:${input.name}`,
			input.opId,
			"data-move",
			async () => {
				const row = stacks.store.byName(input.name);
				if (!row)
					throw new NeoError(
						"NOT_FOUND",
						`The stack ${input.name} does not exist`,
					);
				if (input.id !== undefined && input.id !== row.id)
					throw conflict(
						`${input.name} was deleted and made again since this page was read. Reload the page and look at it first.`,
					);
				if (isElsewhere(row))
					throw new NeoError(
						"INVALID",
						`${row.name} is on another box. neod moves the data of apps on this server only`,
					);
				const open = this.unsettled(row.id);
				if (open) throw conflict(open);
				const busy = stacks.busyByName().get(row.name);
				if (busy) throw conflict(busyText(busy.op));
				await this.ready([this.here(input.to)]);
				const at = this.situation(row);
				const pieces = at ? this.wanted(at, input) : [];
				if (!at || pieces.length === 0) {
					if (
						input.items ||
						(at &&
							this.store.place(row.id) === input.to &&
							!this.store.notHere(this.store.newData(row.id)))
					)
						throw conflict(
							`The data of ${row.name} is on ${this.nameOf(input.to)} already`,
						);
					this.store.setPlace(row.id, input.to);
					stacks.touch(row.name);
					return { jobId: null, from: [] };
				}
				await this.ready(pieces.map((p) => p.at));
				const containers = await this.containers(row.name);
				this.refuseAsleep(row, containers);
				const running = containers.some(runs);
				if (running && !input.stop)
					throw conflict(
						`${row.name} is running. Stop it first, or let neod stop it for this`,
					);
				await this.refuseShared(
					row,
					pieces.map((p) => p.at),
				);
				await this.refuseMounts(
					pieces.map((p) => ({ name: pieceName(p.piece), end: p.at })),
				);
				const params: StackDataMoveParams = {
					stack: row.name as StackDataMoveParams["stack"],
					stackId: row.id as StackDataMoveParams["stackId"],
					to: input.to,
					toName: this.nameOf(input.to),
					all: input.items === undefined,
					items: pieces.map((p) => p.piece.id),
					stop: input.stop,
					running,
					print: at.print,
				};
				const job = await jobs.start("stack.data-move", params);
				stacks.touch(row.name);
				return {
					jobId: job.id,
					from: [...new Set(pieces.map((p) => p.at.place))],
				};
			},
		);
	}

	refuseAsleep(row: StackRow, containers: ContainerRecord[]): void {
		if (containers.some((c) => c.state === "paused"))
			throw conflict(
				`${row.name} is paused. Let it run or stop it, and try again`,
			);
	}

	async refuseShared(row: StackRow, ends: readonly End[]): Promise<void> {
		const who = await this.others(row, ends);
		if (who)
			throw conflict(
				`${who[0]?.toUpperCase()}${who.slice(1)} uses this data too, so neod does not move it. Remove it there first`,
			);
	}

	// ---- the app ----

	/** Compose on the files of the stack's last deploy, as the buttons of the stack do it. */
	private async compose(
		row: StackRow,
		action: "up" | "stop",
		o: {
			log: (line: string) => void;
			signal?: AbortSignal;
			noStart?: boolean;
			createOnly?: { services: string[] | null };
			service?: string;
			beforeUp?: () => Promise<void>;
		},
	): Promise<void> {
		await applyStack(
			lifecycleInput(row, {
				jobId: "data-move",
				action,
				secret: this.deps.stacks.env.secretMap(row),
				service: o.service === undefined ? null : ServiceName.parse(o.service),
			}),
			{
				dataNotHere: (volume) => this.store.volumeNotHere(volume),
				docker: this.deps.docker,
				layout: this.deps.stacks.layoutOf(row),
				log: o.log,
				signal: o.signal ?? new AbortController().signal,
				clock: this.deps.clock,
				started: this.deps.clock(),
				step: () => {},
				progress: () => {},
				...(o.noStart ? { noStart: true } : {}),
				...(o.createOnly ? { createOnly: o.createOnly } : {}),
				...(o.beforeUp ? { beforeUp: o.beforeUp } : {}),
			},
		);
	}

	stop(row: StackRow, log: (line: string) => void): Promise<void> {
		return this.compose(row, "stop", { log });
	}

	/** Makes every container of the app anew from the override that is there, and starts none. */
	remake(row: StackRow, log: (line: string) => void): Promise<void> {
		return this.compose(row, "up", { log, noStart: true });
	}

	/**
	 * Like `remake`, for containers that may be started by others until Compose has replaced them (`left`, as they were in `rest`): Docker's
	 * own start does that to a container with `restart: always` that was stopped. Looks at their start times directly before; after it at the
	 * times of those that are still there, and for those that are gone at what Docker told live meanwhile. `ran`: one was started, and may
	 * have written to the place that is left. `unsure`: Docker did not tell all of it. `error`: what Compose failed with, for the caller to
	 * throw.
	 */
	async replace(
		row: StackRow,
		log: (line: string) => void,
		left: (c: ContainerRecord) => boolean,
		rest: Rest,
	): Promise<{ how: "same" | "ran" | "unsure"; error: unknown }> {
		const seen: { live: DockerFollow | null; old: string[] | null } = {
			live: null,
			old: null,
		};
		let ran = false;
		let failed: unknown = null;
		try {
			try {
				await this.compose(row, "up", {
					log,
					noStart: true,
					beforeUp: async () => {
						// first this: what is started after the look is told
						seen.live =
							(await this.deps.docker.follow?.().catch(() => null)) ?? null;
						const now = (await this.containers(row.name)).filter(left);
						ran = now.some((c) => startedSince(c, rest));
						if (ran) throw conflict(`${row.name} was started meanwhile`);
						seen.old = now.map((c) => c.id);
					},
				});
			} catch (error) {
				if (ran) return { how: "ran", error };
				// Compose was not run: nothing was replaced
				if (seen.old === null) throw error;
				failed = error;
			}
			const { live } = seen;
			const old = seen.old ?? [];
			const now = await this.containers(row.name).catch(() => null);
			if (now === null) return { how: "unsure", error: failed };
			const gone = old.filter((id) => !now.some((c) => c.id === id));
			const told =
				seen.old !== null &&
				(gone.length === 0 || (await live?.toldRemoved(gone)) === true);
			if (
				now.some((c) => old.includes(c.id) && startedSince(c, rest)) ||
				old.some((id) => live?.started(id))
			)
				return { how: "ran", error: failed };
			return { how: told ? "same" : "unsure", error: failed };
		} finally {
			seen.live?.stop();
		}
	}

	/**
	 * For a move nobody can tell of whether the app wrote to one of its places while its containers were replaced (`unsure`), and that has not
	 * started on the place it is to use: compares both copies again. The app is off for that. `different`: the place it is to use lacks
	 * something. `failed`: both are there, and could not be compared. `cut`: the comparison was ended before it could tell, by Docker or by
	 * hand. `ended`: by the owner. `open`: the other one cannot be reached, or somebody started the app.
	 */
	async compareAgain(
		note: DataMoveNote,
		run: Omit<CopyRun, "jobId">,
	): Promise<{ how: Compared | "cut"; why: string }> {
		const rest = [...(note.rest ?? []), ...note.seen];
		const ran = async () =>
			(await this.containers(note.stack)).some(
				(c) =>
					note.items.some(
						(i) => hasMounted(c, i.from) || (i.to && hasMounted(c, i.to)),
					) && startedSince(c, rest),
			);
		const started = { how: "open", why: `${note.stack} was started` } as const;
		if (await ran()) return started;
		const away = await this.awayText(
			note.items.flatMap((i) => (i.to ? [i.from, i.to] : [])),
		);
		if (away) return { how: "open", why: away };
		const volumes = new Set(
			(await this.deps.docker.volumes()).map((v) => v.name),
		);
		// Docker would make an empty volume for one that is gone
		const there = async (end: End) =>
			end.path === null
				? volumes.has(end.volume ?? "")
				: end.place === "system"
					? lookAtFolder(end.path) !== "missing"
					: (await this.onDisk(end.path)) !== false;
		let compared = 0;
		try {
			for (const { from, to, there: copied, ...item } of note.items) {
				if (!to) continue;
				if (!copied) {
					// there was nothing to copy: is there now?
					if (
						(await there(from)) &&
						(
							await this.deps.copier.survey(dataEnd(from), {
								...run,
								jobId: note.jobId,
							})
						).files > 0
					)
						return { how: "different", why: `${pieceName(item)} is new` };
					continue;
				}
				for (const end of [from, to])
					if (!(await there(end)))
						return {
							how: "open",
							why: `${pieceName(item)} on ${this.nameOf(end.place, end.disk)} is gone`,
						};
				const before = compared;
				await this.deps.copier.compare(dataEnd(from), dataEnd(to), {
					...run,
					onProgress: ({ files, bytes }) =>
						run.onProgress?.({ files, bytes: before + bytes }),
					jobId: note.jobId,
				});
				compared += item.bytes;
			}
			return { how: "same", why: "" };
		} catch (error) {
			const ended = run.signal?.aborted && run.signal.reason === ENDED;
			// neod stops: the next start looks at it anew
			if (!ended) run.signal?.throwIfAborted();
			if (await ran()) return started;
			if (ended) return { how: "ended", why: messageOf(ENDED) };
			const reason = error instanceof CopyRefused ? error.reason : "no-answer";
			return {
				how:
					reason === "different"
						? "different"
						: reason === "no-answer"
							? "cut"
							: "failed",
				why: messageOf(error),
			};
		}
	}

	/**
	 * `compareAgain` while a move is settled. It can take hours and holds the app for that, so the owner can end it. Ended by something else it
	 * throws and is begun anew, some times. `isNew`: which place the app gets by the outcome.
	 */
	private async compareSettling(
		row: StackRow,
		note: DataMoveNote,
		opts: { own?: boolean; signal?: AbortSignal },
		log: (line: string) => void,
		isNew: (how: Compared) => boolean,
	): Promise<Compared> {
		const total = note.items.reduce(
			(sum, i) => sum + (i.there ? i.bytes : 0),
			0,
		);
		const stop = new AbortController();
		let tell: (how: Compared) => void = () => {};
		let fail: (error: unknown) => void = () => {};
		const outcome = new Promise<Compared>((done, no) => {
			tell = done;
			fail = no;
		});
		// nobody may wait for it
		outcome.catch(() => {});
		const state: Comparing = {
			stackId: row.id,
			percent: null,
			end: async () => {
				stop.abort(ENDED);
				const now = isNew(await outcome);
				const olds = [...new Set(note.items.map((i) => i.from.place))];
				return now
					? { uses: [note.to], listed: olds }
					: { uses: olds, listed: [note.to] };
			},
		};
		const cuts = this.comparisonsCut.get(note.jobId) ?? 0;
		this.comparing.set(note.jobId, state);
		this.deps.stacks.touch(row.name);
		try {
			let { how, why } = await this.compareAgain(note, {
				log,
				signal: AbortSignal.any([
					stop.signal,
					...(opts.signal ? [opts.signal] : []),
				]),
				onProgress: ({ bytes }) => {
					state.percent =
						total > 0 ? Math.min(100, Math.floor((100 * bytes) / total)) : null;
				},
			});
			if (why) log(why);
			if (how === "cut") {
				if (!opts.own && cuts + 1 < COMPARE_TRIES) {
					this.comparisonsCut.set(note.jobId, cuts + 1);
					throw new ComparisonCut(
						"UNAVAILABLE",
						`The comparison of both copies was stopped before its end: ${why}`,
					);
				}
				how = "failed";
			}
			this.comparisonsCut.delete(note.jobId);
			// its disk went away meanwhile: then the app cannot go there
			if (
				how === "ended" &&
				(await this.awayText(note.items.map((i) => i.from)))
			)
				how = "open";
			tell(how);
			return how;
		} catch (error) {
			fail(error);
			throw error;
		} finally {
			this.comparing.delete(note.jobId);
		}
	}

	/** Whether the copy this move has left on the old place may be the newer one, for the words of its end. */
	leftInDoubt(note: Pick<DataMoveNote, "items">): boolean {
		return this.store
			.olds()
			.some(
				(o) =>
					o.why === "tried" &&
					o.ran === null &&
					note.items.some(
						({ from }) =>
							from.place === o.place &&
							from.disk === o.disk &&
							from.volume === o.volume &&
							from.path === o.path,
					),
			);
	}

	/**
	 * Whether the app wrote to its old place since it was off for the move. Without `rest` a start that is later than the move tells; that there
	 * is none says nothing, for the clock may have been set back.
	 */
	private wroteOld(
		note: DataMoveNote,
		now: readonly ContainerRecord[],
	): boolean {
		return now.some(
			(c) =>
				note.items.some((i) => hasMounted(c, i.from)) &&
				(note.rest
					? startedSince(c, note.rest)
					: runs(c) || (c.startedAt ?? 0) > note.since),
		);
	}

	/**
	 * What the app would run on after the switch, by what Docker says and not by what was asked of Compose. `volume`: a volume of that name
	 * is not the one the copy is in, so nothing may start on it. `containers`: not every container that has the data has its new place, or
	 * one still has an old one.
	 */
	async proof(note: DataMoveNote): Promise<"right" | "volume" | "containers"> {
		const now = await this.containers(note.stack);
		const volumes = await this.deps.docker.volumes();
		let right = true;
		for (const { from, to, services, born } of note.items) {
			const made = volumes.find((v) => v.name === to?.volume);
			if (!to) return "volume";
			if (made ? !isCopy(made, note.stack, to.path, born) : to.path === null)
				return "volume";
			const used = now.filter((c) => services.includes(c.service ?? ""));
			if (
				now.some((c) => hasMounted(c, from)) ||
				used.some((c) => !hasMounted(c, to)) ||
				(used.length > 0 && !made)
			)
				right = false;
		}
		return right ? "right" : "containers";
	}

	/** The names of the new places by which Docker has another volume. One that is only gone is none. */
	private async wrongVolumes(note: DataMoveNote): Promise<string[]> {
		const volumes = await this.deps.docker.volumes();
		return note.items.flatMap(({ to, born }) => {
			const made = volumes.find((v) => v.name === to?.volume);
			if (!to || !made) return [];
			return isCopy(made, note.stack, to.path, born) ? [] : [made.name];
		});
	}

	/** Before the app starts on its new place, and before its old copy is called one. */
	async assertNew(note: DataMoveNote): Promise<void> {
		if ((await this.proof(note)) !== "right")
			throw conflict(
				`${note.stack} was not switched to its new place completely`,
			);
	}

	/** Everything that ran and was well does so again. */
	private async asBefore(note: DataMoveNote): Promise<boolean> {
		const now = await this.containers(note.stack);
		return note.before.every(
			({ service, well: was }) =>
				!was || now.some((c) => c.service === service && well(c)),
		);
	}

	/** Waits until the app is as well as it was. One that falls over is not waited for to the end. */
	private async comesUp(note: DataMoveNote, waitMs: number): Promise<boolean> {
		const start = performance.now();
		let down: number | null = null;
		for (;;) {
			if (await this.asBefore(note)) return true;
			const now = performance.now();
			const over = (await this.containers(note.stack)).some(
				(c) =>
					(c.state === "created" ||
						c.state === "exited" ||
						c.state === "dead" ||
						c.state === "restarting" ||
						c.health === "unhealthy") &&
					note.before.some((b) => b.well && b.service === c.service),
			);
			down = over ? (down ?? now) : null;
			if (now - start >= waitMs || (down !== null && now - down >= DOWN_MS))
				return false;
			await delay(Math.min(POLL_MS, waitMs));
		}
	}

	/** Starts what ran before and waits until it is as well as it was. False when it is not; throws when Docker cannot be asked. */
	async startUp(
		row: StackRow,
		note: DataMoveNote,
		log: (line: string) => void,
		/**
		 * After a cut the app is held for this, and where it runs is decided already: Compose's waiting and ours share the time. `found`: its
		 * containers are the ones the cut left, `remade`: neod has just had all of them made anew.
		 */
		held: "found" | "remade" | null = null,
	): Promise<boolean> {
		const { waitMs = WAIT_MS } = this.deps;
		const start = performance.now();
		await this.startRan(
			row,
			note,
			log,
			held ? WAIT_MS : UP_MS,
			held === "found",
		);
		const left = waitMs - (held ? performance.now() - start : 0);
		if (!(await this.comesUp(note, Math.max(left, Math.min(waitMs, DOWN_MS)))))
			return false;
		await delay(this.deps.watchMs ?? WATCH_MS, undefined, { ref: false });
		return this.asBefore(note);
	}

	/**
	 * A cut may have left two containers of a service, the old one half removed. The `up` that removes it does not start the new one and
	 * waits for it to the end; the next one starts it. So Compose does first what it does before a start, and that alone: one that is as it
	 * should be stays as it is, and none is started. That is for the whole app, also what was off: Start would fail on the old one there.
	 * Compose does ask Docker to start one that is paused or dead, Docker refuses, and the pass ends there: such a service is left out.
	 */
	private async clearTwins(
		row: StackRow,
		log: (line: string) => void,
		signal: AbortSignal,
		/** The services that are to start: they have their own try when it fails for the whole app. */
		services: readonly string[] = [],
	): Promise<void> {
		const pass = async (services: string[] | null) => {
			try {
				await this.compose(row, "up", {
					log,
					signal,
					createOnly: { services },
				});
				return true;
			} catch (error) {
				log(messageOf(error));
				this.deps.onError(
					`the containers of ${row.name} could not be looked over before the start`,
					error,
				);
				return false;
			}
		};
		const now = await this.containers(row.name);
		const stuck = (service: string) => {
			const its = now.filter((c) => c.service === service);
			return (
				its.length > 0 &&
				its.every((c) => ["paused", "dead", "removing"].includes(c.state))
			);
		};
		const all = this.servicesOf(row);
		const some = all.filter((service) => !stuck(service));
		if (some.length === 0) return;
		if (await pass(some.length === all.length ? null : some)) return;
		for (const service of services) if (!stuck(service)) await pass([service]);
	}

	private servicesOf(row: StackRow): string[] {
		const { frozen } = this.deps.stacks.layoutOf(row);
		return Object.keys(
			(JSON.parse(readFileSync(frozen, "utf8")) as ComposeModel).services,
		);
	}

	/** Starts the services that ran before, and no other. `found`: the containers are the ones a cut left. */
	private async startRan(
		row: StackRow,
		note: DataMoveNote,
		log: (line: string) => void,
		forMs = UP_MS,
		found = false,
	): Promise<void> {
		const all = this.servicesOf(row);
		const ran = new Set(note.before.map((b) => b.service));
		const some = all.every((service) => ran.has(service))
			? null
			: [...ran].filter((service) => all.includes(service));
		const signal = AbortSignal.timeout(forMs);
		if (found) await this.clearTwins(row, log, signal, some ?? []);
		try {
			if (!some) await this.compose(row, "up", { log, signal });
			for (const service of some ?? [])
				await this.compose(row, "up", { log, signal, service });
		} catch (error) {
			log(messageOf(error));
		}
	}

	// ---- the override ----

	private saved(layout: StackLayout) {
		return {
			override: join(layout.neoDir, "data-move.override.yaml"),
			shown: join(layout.neoDir, "data-move.deployed-override.yaml"),
		};
	}

	/** The override and its shown copy, kept beside them until the move is settled. */
	keepOverride(layout: StackLayout): void {
		const at = this.saved(layout);
		for (const [from, to] of [
			[layout.override, at.override],
			[layout.deployedOverride, at.shown],
		] as const)
			if (existsSync(from))
				writeFileAtomic(to, readFileSync(from, "utf8"), {
					mode: 0o600,
					durable: true,
				});
			else rmSync(to, { force: true });
	}

	/** The override with the new places, and its hash. */
	newOverride(
		at: Situation,
		note: {
			items: readonly {
				id: string;
				kind: MoveItem["kind"];
				key: string;
				to: End | null;
			}[];
		},
	): { text: string; sha256: string; placed: PlacedData[] } {
		const placed = note.items.flatMap((item): PlacedData[] => {
			const found = at.pieces.find((p) => p.piece.id === item.id);
			if (!found || !item.to?.volume)
				throw new NeoError("INTERNAL", "A part of the app's data is not known");
			const { id } = found.piece;
			// what the file does not name has no place in the override
			if (found.piece.uses.length === 0) return [];
			return [
				{
					id,
					kind: item.kind,
					key: item.key,
					uses: found.piece.uses,
					volume: item.to.volume,
					path: item.to.path,
				},
			];
		});
		const text = placeData(readFileSync(at.layout.override, "utf8"), placed);
		return { text, sha256: sha256Hex(text), placed };
	}

	writeOverride(
		layout: StackLayout,
		next: { text: string; placed: PlacedData[] },
	): void {
		writeFileAtomic(layout.override, next.text, { mode: 0o600, durable: true });
		if (existsSync(layout.deployedOverride))
			writeFileAtomic(
				layout.deployedOverride,
				placeData(readFileSync(layout.deployedOverride, "utf8"), next.placed),
				{ mode: 0o600 },
			);
	}

	private putOverrideBack(layout: StackLayout): void {
		const at = this.saved(layout);
		if (existsSync(at.override))
			writeFileAtomic(layout.override, readFileSync(at.override, "utf8"), {
				mode: 0o600,
				durable: true,
			});
		if (existsSync(at.shown))
			writeFileAtomic(layout.deployedOverride, readFileSync(at.shown, "utf8"), {
				mode: 0o600,
			});
	}

	private dropSaved(layout: StackLayout): void {
		const at = this.saved(layout);
		for (const file of [at.override, at.shown]) rmSync(file, { force: true });
	}

	// ---- how it ends ----

	/**
	 * Ends a move: "moved" when the app is on the new copies, else "undone" (it is on its old places). Which of the two is told by what its
	 * containers have mounted, by whether one of them ran on the new copies, and by which disk is there. No copy is lost with either end:
	 * see `mayRemove`. Throws when Docker cannot be asked or did not do it; the note stays then, and it is tried again. `own`: the job itself
	 * asks. Only it goes back from a new place the app had started on, and only while nothing was written there. `startFailed`: it has waited
	 * for the app already.
	 */
	async settle(
		note: DataMoveNote,
		opts: {
			own?: boolean;
			startFailed?: boolean;
			log?: (line: string) => void;
			/** Ends a comparison, which may take long, when neod stops. */
			signal?: AbortSignal;
		} = {},
	): Promise<"moved" | "undone"> {
		const log = opts.log ?? (() => {});
		// a copy that still runs belongs to a neod that is gone
		await this.deps.copier.clear(note.jobId);
		const row = this.deps.stacks.store.byId(note.stackId);
		if (row && note.phase !== "clean") {
			if (note.phase === "back" && (await this.ranSince(note))) {
				// cut while it went back, and started on the new copies meanwhile: those are the newer ones now
				note = {
					...note,
					phase: "switch",
					ran: true,
					fresh: [],
					// that was about the new copies, and is known now
					unsure: false,
				};
				this.notes.put(note);
			}
			if (note.phase === "switch") {
				if (await this.goesOn(row, note, opts, log)) return "moved";
				note = this.latest(note);
			}
			await this.back(row, note, opts, log);
			this.dropSaved(this.deps.stacks.layoutOf(row));
		}
		await this.putDown(this.latest(note));
		return "undone";
	}

	/**
	 * The app goes on with these copies, for the disk with the data it uses is away: the switch of a move, without the copying. What it used
	 * goes on the list, as what may be newer. Cut anywhere, it is settled like a move.
	 */
	async useOther(
		row: StackRow,
		at: Situation,
		copies: readonly OldRow[],
	): Promise<void> {
		const open = this.unsettled(row.id);
		if (open) throw conflict(open);
		const busy = this.deps.stacks.busyByName().get(row.name);
		if (busy) throw conflict(busyText(busy.op));
		const [first] = copies;
		if (!first) throw new NeoError("INTERNAL", "no copy was chosen");
		const now = await this.containers(row.name);
		if (now.some(runs) || now.some((c) => c.state === "paused"))
			throw conflict(`${row.name} is running. Stop it first`);
		const volumes = await this.deps.docker.volumes();
		const items = copies.map((copy): MoveItem => {
			const { place, disk, volume, path } = copy;
			const found = at.pieces.find((p) => p.piece.id === copy.item);
			if (!found) throw new NeoError("INTERNAL", "A copy is of no known data");
			return {
				id: copy.item,
				kind: copy.kind,
				key: copy.key,
				from: found.at,
				to: { place, disk, volume, path, made: false },
				bytes: copy.bytes ?? 0,
				there: true,
				whole: true,
				born:
					path === null
						? (volumes.find((v) => v.name === volume)?.createdAt ?? null)
						: null,
				services: [...new Set(found.piece.uses.map((u) => u.service))],
			};
		});
		const note: DataMoveNote = {
			jobId: newOldId(),
			stackId: row.id as DataMoveNote["stackId"],
			stack: row.name as DataMoveNote["stack"],
			to: first.place,
			toDisk: first.disk,
			all: true,
			start: false,
			ran: false,
			fresh: [],
			switched: true,
			seen: [],
			rest: now.map(({ id, startedAt }) => ({ id, startedAt })),
			unsure: false,
			chosen: true,
			before: [],
			phase: "switch",
			items,
			override: null,
			since: this.deps.clock(),
		};
		// Docker was asked meanwhile: another call may have been faster. From here to the note nothing is waited for
		const meanwhile = this.unsettled(row.id);
		if (meanwhile) throw conflict(meanwhile);
		const work = this.deps.stacks.busyByName().get(row.name);
		if (work) throw conflict(busyText(work.op));
		if (this.situation(row)?.print !== at.print)
			throw conflict(`${row.name} was changed meanwhile. Look at it again`);
		this.working.add(note.jobId);
		try {
			this.keepOverride(at.layout);
			this.notes.put(note);
			if ((await this.settle(note)) !== "moved") {
				const other = await this.awayText([first]);
				throw conflict(
					other
						? `The other copy of ${row.name} cannot be reached any more (${other}), so ${row.name} keeps the place it had`
						: (await this.awayText(items.map((i) => i.from)))
							? `neod could not switch ${row.name} to the other copy, so it keeps the place it had`
							: `The disk with the data of ${row.name} is there again, so ${row.name} stays on it`,
				);
			}
		} finally {
			this.working.delete(note.jobId);
			this.deps.stacks.touch(row.name);
		}
	}

	private latest(note: DataMoveNote): DataMoveNote {
		return this.notes.list().find((n) => n.jobId === note.jobId) ?? note;
	}

	/** Before the app starts on its new place: from here on the new copy may be the newer one. */
	starting(note: DataMoveNote, now: ContainerRecord[]): DataMoveNote {
		const next = { ...note, ran: true, fresh: now.map((c) => c.id) };
		this.notes.put(next);
		return next;
	}

	/**
	 * Whether the app ran on its new place, by its containers and by what was noted before its start there. `maybe`: a container that was
	 * made for it is gone.
	 */
	private ranThere(
		note: DataMoveNote,
		now: readonly ContainerRecord[],
	): "yes" | "maybe" | "no" {
		if (
			now.some(
				(c) =>
					c.startedAt !== null &&
					note.items.some((i) => i.to !== null && hasMounted(c, i.to)),
			)
		)
			return "yes";
		if (!note.ran) return "no";
		if (note.fresh.length === 0) return "yes";
		const made = note.fresh.map((id) => now.find((c) => c.id === id));
		if (made.some((c) => c && c.startedAt !== null)) return "yes";
		return made.some((c) => !c) ? "maybe" : "no";
	}

	/** Whether a container has run on the new copies since neod knew that nothing was written there. */
	private async ranSince(note: DataMoveNote): Promise<boolean> {
		return (await this.containers(note.stack)).some(
			(c) =>
				note.items.some((i) => i.to !== null && hasMounted(c, i.to)) &&
				(runs(c) ||
					!note.seen.some((s) => s.id === c.id && s.startedAt === c.startedAt)),
		);
	}

	/**
	 * The app goes back. `seen`: its containers when that was safe. `ran`: it wrote, or may have, to the new copies, and the list says so.
	 * False, for the end of `goesOn`.
	 */
	private goBack(
		note: DataMoveNote,
		seen: readonly Pick<ContainerRecord, "id" | "startedAt">[],
		ran: "yes" | "maybe" | "no" = "no",
	): false {
		const latest = this.latest(note);
		this.notes.put({
			...latest,
			ran: ran !== "no",
			// its containers are made anew now, and tell no more of it
			fresh: ran === "yes" ? [] : latest.fresh,
			unsure: false,
			phase: "back",
			seen: seen.map(({ id, startedAt }) => ({ id, startedAt })),
		});
		return false;
	}

	/** After the switch: whether the app is on its new places for good. Else the note says `back`. */
	private async goesOn(
		row: StackRow,
		note: DataMoveNote,
		opts: { own?: boolean; startFailed?: boolean; signal?: AbortSignal },
		log: (line: string) => void,
	): Promise<boolean> {
		const layout = this.deps.stacks.layoutOf(row);
		let now = await this.containers(note.stack);
		let remade = false;
		const has = (c: ContainerRecord, which: "from" | "to") =>
			note.items.some((i) => {
				const end = i[which];
				return end !== null && hasMounted(c, end);
			});
		const known = this.ranThere(note, now);
		const ran = known !== "no";
		// a version that did not note how the containers were
		if (!note.rest && !note.chosen) note = { ...note, unsure: true };
		const proof = await this.proof(note);
		if (proof === "volume") {
			// the app ran on the new copies and one is still there: going back would take the older data for the newest
			const wrong = ran ? await this.wrongVolumes(note) : [];
			if (wrong.length > 0) {
				if (now.some((c) => has(c, "to") && runs(c))) await this.stop(row, log);
				throw conflict(
					`Docker has another volume by the name ${wrong.join(", ")}, which is not where neod put the data of ${row.name}. ${row.name} is stopped and both copies of its data stay. Look at what is in that volume; when you do not need it, remove the containers of ${row.name} and then the volume with "docker volume rm"${GOES_ON}`,
				);
			}
			this.deps.say(
				row.name,
				`A volume of ${row.name} on its new place is not the one its data was copied to, so it goes back to its old place`,
			);
			return this.goBack(note, now, known);
		}
		const oldAway = () => this.awayText(note.items.map((i) => i.from));
		const newAway = await this.awayText([
			{ place: note.to, disk: note.toDisk },
		]);
		if (proof !== "right" || !this.isSwitched(layout, note)) {
			// Half switched. The new copies are whole: they are taken when the app ran on them, and when they are all there is. Not when it ran on
			// the old ones since they were copied, as Docker's own start lets it: then those are the newer ones, wherever their disk is.
			const wrote = !note.chosen && this.wroteOld(note, now);
			if (!ran && (newAway || wrote || !(await oldAway())))
				return this.goBack(note, now);
			// it ran on both
			if (wrote) {
				note = { ...note, unsure: true };
				this.notes.put(note);
			}
			const sure = ran || note.chosen;
			const next = await this.forward(row, note, newAway !== null, sure, log);
			now = await this.containers(note.stack);
			if (!next) return this.goBack(note, now);
			note = next;
			remade = newAway === null;
		}
		if (note.unsure && !ran) {
			const gone = await oldAway();
			if (newAway && !gone) return this.goBack(note, now);
			// without the old one there is nothing to compare with
			if (gone) log(gone);
			else {
				if (!opts.own && !this.comparisonsCut.has(note.jobId))
					this.deps.say(
						row.name,
						`The move of the data of ${row.name} was cut off while it was switched. neod compares both copies once more; ${row.name} stays off until that is done. You can end the move on its Storage tab, then ${row.name} goes back to its old place`,
					);
				log("comparing both copies once more");
				const how = await this.compareSettling(
					row,
					note,
					opts,
					log,
					(x) => x === "same" || x === "open",
				);
				// nothing was started since `now`: one that is started after all is seen by that
				if (how === "ended") return this.goBack(note, now);
				if (how === "different" || how === "failed")
					return this.goBack(note, await this.containers(note.stack));
				if (how === "same") {
					note = { ...note, unsure: false };
					this.notes.put(note);
				}
			}
		}
		const found = !opts.own && !remade && !newAway;
		if (found && !note.start) {
			await this.clearTwins(row, log, AbortSignal.timeout(WAIT_MS));
			await this.assertNew(note);
		}
		if (
			!note.start ||
			((await this.asBefore(note)) && !(found && hasTwin(now)))
		) {
			this.finish(row, note);
			return true;
		}
		if (newAway) {
			if (!ran && !(await oldAway())) return this.goBack(note, now);
			this.finish(row, note);
			this.deps.waits(row);
			this.deps.say(
				row.name,
				`${row.name} is on its new place, which may hold what it wrote last. It starts when the disk is back (${newAway})`,
			);
			return true;
		}
		if (!opts.startFailed) {
			note = this.starting(note, now);
			const held = opts.own ? null : remade ? "remade" : "found";
			if (await this.startUp(row, note, log, held)) {
				await this.assertNew(note);
				this.finish(row, note);
				return true;
			}
		}
		const seen = opts.own ? await this.untouched(row, note, log) : null;
		if (seen) return this.goBack(note, seen);
		this.finish(row, note);
		this.deps.say(
			row.name,
			`${row.name} did not come up as before. It stays on its new place, which may hold what it wrote last. Look at its logs; its old copy is still there`,
		);
		if (opts.own) await this.startRan(row, note, log);
		return true;
	}

	private isSwitched(layout: StackLayout, note: DataMoveNote): boolean {
		return (
			existsSync(layout.override) &&
			sha256Hex(readFileSync(layout.override, "utf8")) === note.override
		);
	}

	/** Finishes a switch that was cut in the middle: every container is made for the new places. Null when the app ran on the old ones meanwhile. */
	private async forward(
		row: StackRow,
		note: DataMoveNote,
		away: boolean,
		/** The new copies are the ones to take, whatever happens to the old ones now. */
		sure: boolean,
		log: (line: string) => void,
	): Promise<DataMoveNote | null> {
		const layout = this.deps.stacks.layoutOf(row);
		if (!this.isSwitched(layout, note)) {
			if (!existsSync(layout.override)) this.putOverrideBack(layout);
			const at = this.situation(row);
			if (!at)
				throw new NeoError("INTERNAL", `The files of ${row.name} are missing`);
			const next = this.newOverride(at, note);
			note = { ...note, override: next.sha256 };
			this.notes.put(note);
			this.writeOverride(layout, next);
		}
		const isOld = (c: ContainerRecord) =>
			note.items.some((i) => hasMounted(c, i.from));
		const now = await this.containers(note.stack);
		const old = now.filter(isOld);
		if (sure && old.some(runs)) await this.stop(row, log);
		if (away) {
			// none can be made for a disk that is not there: without them the next start makes them from the override
			for (const c of old)
				await this.deps.docker.containerAction(c.id, "remove");
			return note;
		}
		if (sure) await this.remake(row, log);
		else {
			const { unsure } = note;
			note = { ...note, unsure: true };
			this.notes.put(note);
			const { how, error } = await this.replace(
				row,
				log,
				isOld,
				note.rest ?? now,
			);
			if (how === "ran") return null;
			if (how === "same") {
				note = { ...note, unsure };
				this.notes.put(note);
			}
			if (error) throw error;
		}
		await this.assertNew(note);
		return note;
	}

	/**
	 * The containers of the app when the new copies were still the same as the old ones, with the app off. Null when they are not, or when
	 * it cannot be told: that counts as written to.
	 */
	private async untouched(
		row: StackRow,
		note: DataMoveNote,
		log: (line: string) => void,
	): Promise<ContainerRecord[] | null> {
		try {
			// not back to a disk that is away
			await this.ready(note.items.flatMap((i) => (i.to ? [i.from, i.to] : [])));
			const isNew = (c: ContainerRecord) =>
				note.items.some((i) => i.to !== null && hasMounted(c, i.to));
			const first = await this.containers(note.stack);
			if (
				first.some(isNew) &&
				first.filter(isNew).every((c) => c.startedAt === null)
			)
				return first;
			await this.stop(row, log);
			const seen = await this.containers(note.stack);
			if (seen.some(runs)) return null;
			const run = { jobId: note.jobId, log };
			for (const { from, to, there } of note.items) {
				if (!to) return null;
				if (there)
					await this.deps.copier.compare(dataEnd(from), dataEnd(to), run);
				else if ((await this.deps.copier.survey(dataEnd(to), run)).files > 0)
					return null;
			}
			return seen;
		} catch (error) {
			log(messageOf(error));
			return null;
		}
	}

	/** The rows, the old copies and the end of the note count together. */
	finish(row: StackRow, note: DataMoveNote): void {
		const at = this.deps.clock();
		this.store.together(() => {
			for (const item of note.items) {
				if (!item.to) continue;
				const { id, kind, key } = item;
				// a copy that is used again is no old one
				for (const old of this.store.olds())
					if (old.volume !== null && old.volume === item.to.volume)
						this.store.dropOld(old.id);
				this.store.put({
					stackId: row.id,
					item: id,
					kind,
					key,
					place: item.to.place,
					disk: item.to.disk,
					volume: item.to.volume,
					path: item.to.path,
					at,
				});
				if (!item.there) continue;
				this.store.putOld({
					id: newOldId(),
					stackId: row.id,
					stackName: row.name,
					item: id,
					kind,
					key,
					...item.from,
					bytes: item.bytes,
					at,
					// the copy the app does not use is the newer one, or may be: it is not called an old one
					why: note.chosen || note.unsure ? "tried" : "moved",
					ran: note.chosen ? "here" : null,
					// the app's own data, not a copy that was made
					whole: true,
				});
			}
			if (note.all) this.store.setPlace(row.id, note.to);
			this.notes.drop(note.jobId);
		});
		try {
			this.deps.moved?.(
				row.id,
				note.items.flatMap((i) =>
					i.to?.volume ? [{ from: i.from.volume, to: i.to.volume }] : [],
				),
			);
		} catch (error) {
			this.deps.onError(`the settings of ${row.name}'s backup`, error);
		}
		if (note.unsure)
			this.deps.say(
				row.name,
				`neod could not tell whether ${row.name} wrote to its old place while it was switched, nor compare the two copies. It uses the copy on ${this.nameOf(note.to, note.toDisk)}; the other one may be the newer one. There is no way back to that one in neod: look at the app before you delete it on the Storage tab`,
			);
		const layout = this.deps.stacks.layoutOf(row);
		this.dropSaved(layout);
		if (row.deployedRev !== null && existsSync(layout.deployedOverride))
			this.deps.stacks.store.updateRevision(row.id, row.deployedRev, {
				overrideText: readFileSync(layout.deployedOverride, "utf8"),
			});
	}

	/** The app is on its old places again, and runs when it ran before. When their disk is away it starts as soon as that is back. */
	private async back(
		row: StackRow,
		note: DataMoveNote,
		opts: { own?: boolean; signal?: AbortSignal },
		log: (line: string) => void,
	): Promise<void> {
		const layout = this.deps.stacks.layoutOf(row);
		const isNew = (c: ContainerRecord) =>
			note.items.some((i) => i.to !== null && hasMounted(c, i.to));
		/** The new copies are the newer ones after all: the next look goes on to them. */
		const forward = (from: DataMoveNote) => {
			this.notes.put({
				...from,
				phase: "switch",
				ran: true,
				fresh: [],
				unsure: false,
			});
			return new NeoError(
				"UNAVAILABLE",
				`${row.name} was started while it went back to its old place`,
			);
		};
		if (note.phase === "back") this.putOverrideBack(layout);
		const made = (await this.containers(note.stack)).filter(isNew);
		if (made.some(runs)) await this.stop(row, log);
		// one started this moment has written to the new copies: the next look decides that anew
		if (note.phase === "back" && (await this.ranSince(note)))
			throw new NeoError(
				"UNAVAILABLE",
				`${row.name} was started while it went back to its old place`,
			);
		const away =
			note.start || note.switched || made.length > 0
				? await this.awayText(note.items.map((i) => i.from))
				: null;
		if (away) {
			// none can be made for a disk that is not there: without them the next start makes them from the override, on the old place
			for (const c of made)
				await this.deps.docker.containerAction(c.id, "remove");
		} else if (made.some((c) => c.startedAt !== null)) {
			// they ran, so they can be started: then the new copies are the newer ones after all
			this.notes.put({ ...note, unsure: true });
			const { how, error } = await this.replace(row, log, isNew, note.seen);
			if (how === "ran") throw forward(note);
			if (how === "same") this.notes.put({ ...note, unsure: false });
			if (error) throw error;
		} else if (made.length > 0) await this.remake(row, log);
		if ((await this.containers(note.stack)).some(isNew))
			throw new NeoError(
				"UNAVAILABLE",
				`${row.name} could not be put back on its old place yet`,
			);
		const latest = this.latest(note);
		if (latest.unsure && !latest.ran) {
			const how = await this.compareSettling(
				row,
				latest,
				opts,
				log,
				(x) => x === "different",
			);
			if (how === "different") throw forward(latest);
			if (how === "same") this.notes.put({ ...latest, unsure: false });
			else
				this.deps.say(
					row.name,
					`neod could not tell whether ${row.name} wrote to the copy on ${this.nameOf(note.to, note.toDisk)} before it went back to its old place, nor compare the two. That copy may be the newer one. Look at the app before you delete it on the Storage tab`,
				);
		}
		if (!note.start) {
			if (!opts.own && note.switched && made.length === 0 && !away)
				await this.clearTwins(row, log, AbortSignal.timeout(WAIT_MS));
			return;
		}
		if (away) {
			this.deps.waits(row);
			this.deps.say(
				row.name,
				`${row.name} is on its old place and starts when the disk is back (${away})`,
			);
			return;
		}
		const held = opts.own ? null : made.length > 0 ? "remade" : "found";
		if (!(await this.startUp(row, note, log, held)))
			this.deps.say(
				row.name,
				`${row.name} is on its old place again, but it did not come up as before. Look at its logs`,
			);
	}

	/**
	 * What a move made and the app does not use: on the list of old copies, except what `mayRemove` lets neod remove. The one place where a
	 * move lets go of a copy.
	 */
	private async putDown(note: DataMoveNote): Promise<void> {
		const app = { id: note.stackId, name: note.stack };
		const made = note.items.filter((i) => i.to?.made);
		const rest = made.filter((i) => mayRemove(note, i));
		const list = (i: MoveItem, why: OldRow["why"]) => {
			if (i.to)
				this.list(app, {
					...i,
					end: i.to,
					bytes: i.there ? i.bytes : null,
					why,
					ran: note.ran && note.fresh.length === 0 ? "here" : null,
					whole: isWhole(i),
				});
		};
		// with the end of the note: a second look finds nothing left to list
		this.store.together(() => {
			for (const i of made)
				if (!rest.includes(i))
					list(i, note.ran || note.unsure ? "tried" : "unused");
			if (rest.length === 0) this.notes.drop(note.jobId);
			else
				this.notes.put({ ...note, phase: "clean", start: false, items: rest });
		});
		if (rest.length === 0) return;
		try {
			const all = await this.deps.docker.containers({ all: true });
			const used = this.store.allRows();
			for (const i of rest) {
				const { to } = i;
				if (!to) continue;
				if (
					!this.knows(to) ||
					all.some((c) => hasMounted(c, to)) ||
					used.some((r) => r.volume === to.volume)
				)
					list(i, "unfinished");
				else await this.removeEnd(to, note.jobId);
			}
			this.notes.drop(note.jobId);
		} catch (error) {
			// the app is settled and can be used; only the unfinished copy is still there
			this.deps.onError(
				`an unfinished copy of the data of ${note.stack} could not be removed yet`,
				error,
			);
		}
	}

	/** Removes a copy: Docker's volume, and on a data disk its folder. */
	async removeEnd(
		end: End,
		jobId: string,
		signal?: AbortSignal,
	): Promise<void> {
		const { docker, copier } = this.deps;
		await this.ready([end]);
		await this.refuseMounts([{ name: "this copy", end }]);
		// the volume first: while Docker has it mounted nothing is removed, and its removal takes no file on a data disk
		if (
			end.volume !== null &&
			(await docker.volumes()).some((v) => v.name === end.volume)
		)
			await docker.removeVolume(end.volume);
		if (end.path !== null)
			await copier.remove(dirname(end.path), basename(end.path), {
				jobId,
				...(signal ? { signal } : {}),
			});
	}

	/** For the end of a sentence: that a whole copy is still there. */
	leftText(note: Pick<DataMoveNote, "stackId" | "since">): string {
		return this.store
			.olds()
			.some(
				(o) =>
					o.stackId === note.stackId &&
					(o.why === "unused" || o.why === "tried") &&
					o.at >= note.since,
			)
			? ". The copy that was made stays on its Storage tab until you delete it"
			: "";
	}

	// ---- after a restart ----

	start(): void {
		void this.recover();
		this.timer ??= setInterval(() => void this.recover(), RETRY_MS);
		this.timer.unref?.();
	}

	stopLooking(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** Ends a move that cannot be settled, as the owner can: the app is free again, on the place it has now, and nothing is deleted. */
	private async giveUp(note: DataMoveNote, why: unknown): Promise<void> {
		const now = this.latest(note);
		const row = this.deps.stacks.store.byId(note.stackId);
		if (!row || now.phase === "clean") return;
		try {
			const { uses } = await this.end(row, now, []);
			this.failed.delete(note.jobId);
			this.deps.say(
				row.name,
				`The move of the data of ${row.name} was ended, for it could not be finished: ${messageOf(why).replace(GOES_ON, `. Then deploy ${row.name}`)}. The app has its data on ${uses.map((p) => this.nameOf(p)).join(" and ")} now. Look at the app: does it run, and does it have everything? The other copy is on its Storage tab, and nothing was deleted`,
			);
			if (note.start) this.deps.waits(row);
		} catch (error) {
			// Docker does not answer: nothing can be done with the app either, and it is tried again
			this.deps.onError(
				`the move of the data of ${note.stack} could not be ended`,
				error,
			);
		}
	}

	/** Settles every move no job works on any more. One that cannot be settled yet is tried again, and ended after some tries. */
	async recover(): Promise<void> {
		if (this.settling) return;
		this.settling = true;
		try {
			const running = new Set(
				this.deps.jobs.activeParams("stack.data-move").map((j) => j.id),
			);
			for (const note of this.notes.list()) {
				if (running.has(note.jobId) || this.working.has(note.jobId)) continue;
				// ended while another one was settled
				if (!this.notes.list().some((n) => n.jobId === note.jobId)) continue;
				// the app is being deleted: that ends the move too
				if (this.deps.stacks.busyByName().get(note.stack)?.jobId) continue;
				this.working.add(note.jobId);
				try {
					const end = await this.settle(note);
					if (note.phase !== "clean")
						this.deps.say(
							note.stack,
							end === "moved"
								? `The move to ${this.nameOf(note.to, note.toDisk)} was cut off at its end. The app is on its new place`
								: `The move to ${this.nameOf(note.to, note.toDisk)} was cut off. The app is on its old place${this.leftText(note)}`,
						);
				} catch (error) {
					this.deps.onError(
						`the move of the data of ${note.stack} could not be settled yet`,
						error,
					);
					// begun anew in a minute, and counted there
					if (error instanceof ComparisonCut) {
						this.deps.stacks.touch(note.stack);
						continue;
					}
					// while Docker does not answer nothing can be done with the app either: that is no try
					const answers = await this.deps.docker.volumes().then(
						() => true,
						() => false,
					);
					if (answers) {
						const times = (this.failed.get(note.jobId) ?? 0) + 1;
						this.failed.set(note.jobId, times);
						if (times >= SETTLE_TRIES) await this.giveUp(note, error);
					}
				} finally {
					this.working.delete(note.jobId);
				}
				this.deps.stacks.touch(note.stack);
			}
		} finally {
			this.settling = false;
		}
	}
}

/** Whether a service has two containers with one number: what a cut leaves while Compose replaces one by the other. */
const hasTwin = (containers: readonly ContainerRecord[]): boolean => {
	const seen = new Set<string>();
	return containers.some((c) => {
		if (c.labels["com.docker.compose.oneoff"] === "True") return false;
		const which = `${c.service} ${c.labels["com.docker.compose.container-number"]}`;
		if (seen.has(which)) return true;
		seen.add(which);
		return false;
	});
};

/** The names of the pieces of a move, for the words of the job. */
export const moveNames = (note: Pick<DataMoveNote, "items">): string =>
	note.items.map((i) => pieceName(i)).join(", ");
