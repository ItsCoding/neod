import {
	dayIn,
	dayStartIn,
	MEMORY_NOTE_USAGE_DAYS,
	type MemoryDelete,
	type MemoryNotePause,
	type MemoryNoteUsage,
	type MemoryNoteUsageRequest,
	NeoError,
	type NoteStatusReply,
	type NoteStatusRequest,
} from "@neo/shared";
import {
	and,
	asc,
	count,
	countDistinct,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	lte,
	or,
} from "drizzle-orm";
import type { Db } from "../../db/open.js";
import {
	memoryDevice,
	memoryNoteCall,
	memoryNotePause,
	memoryRunningNote,
} from "../../db/schema.js";

// What computers say of their running notes: why notes are paused or stopped and since when, and what the calls of their
// model took. Numbers and fixed words only: nothing of a conversation comes here. Rows go with their project and computer.

const DAY_MS = 86_400_000;
const KEPT_MS = 400 * DAY_MS;
/** The most of one computer in 24 hours: a call is made at most once a minute for each project. */
export const NOTE_CALLS_PER_DAY = 3000;
const PAUSES_PER_DAY = 500;
/** A stop that no later call ended is not told for longer than this. */
const OPEN_MS = 7 * DAY_MS;

export interface NoteStatus {
	/** Takes one delivery; `project` says which project a folder is, undefined when neod does not take from it. */
	add(
		device: string,
		request: NoteStatusRequest,
		project: (localId: string) => string | undefined,
	): NoteStatusReply;
	/** The computers whose notes are paused or stopped now, at most one of each. */
	paused(): MemoryNotePause[];
	/** `zone`: the days are this one's. */
	usage(request: MemoryNoteUsageRequest, zone: string): MemoryNoteUsage;
	/** What the owner deletes takes these numbers of before `before` with it; an age takes none. */
	forget(what: MemoryDelete, before: number): void;
}

const pauseOf = (
	row: typeof memoryNotePause.$inferSelect,
): MemoryNotePause => ({
	device: row.deviceId,
	project: row.projectId,
	why: row.why,
	since: row.since,
	until: row.until,
});

export function createNoteStatus(deps: {
	db: Db;
	clock: () => number;
}): NoteStatus {
	const { db, clock } = deps;

	const lately = (
		table: typeof memoryNoteCall | typeof memoryNotePause,
		device: string,
		since: number,
	) =>
		db
			.select({ n: count() })
			.from(table)
			.where(
				and(
					eq(table.deviceId, device),
					gte(
						table === memoryNoteCall
							? memoryNoteCall.at
							: memoryNotePause.since,
						since,
					),
				),
			)
			.get()?.n ?? 0;

	return {
		add(device, request, project) {
			const now = clock();
			let stored = 0;
			let refused = 0;
			db.transaction(() => {
				db.delete(memoryNoteCall)
					.where(lt(memoryNoteCall.at, now - KEPT_MS))
					.run();
				db.delete(memoryNotePause)
					.where(lt(memoryNotePause.since, now - KEPT_MS))
					.run();
				let calls = lately(memoryNoteCall, device, now - DAY_MS);
				for (const call of request.calls) {
					const of = project(call.localId);
					const at = now - call.ago;
					if (!of || at < now - KEPT_MS || calls >= NOTE_CALLS_PER_DAY) {
						refused++;
						continue;
					}
					calls += db
						.insert(memoryNoteCall)
						.values({
							deviceId: device,
							id: call.id,
							projectId: of,
							at,
							inputTokens: call.input,
							outputTokens: call.output,
							plan: call.plan,
						})
						.onConflictDoNothing()
						.run().changes;
					// one that was here already is done with too
					stored++;
				}
				let pauses = lately(memoryNotePause, device, now - DAY_MS);
				for (const pause of request.pauses) {
					const of =
						pause.localId === undefined ? null : project(pause.localId);
					const since = now - pause.ago;
					const have = db
						.select({ since: memoryNotePause.since })
						.from(memoryNotePause)
						.where(
							and(
								eq(memoryNotePause.deviceId, device),
								eq(memoryNotePause.id, pause.id),
							),
						)
						.get();
					if (of === undefined || (!have && pauses >= PAUSES_PER_DAY)) {
						refused++;
						continue;
					}
					// its beginning stays as first told: only the end is news
					const until =
						pause.lasts === undefined
							? null
							: (have?.since ?? since) + pause.lasts;
					if (!have) pauses++;
					db.insert(memoryNotePause)
						.values({
							deviceId: device,
							id: pause.id,
							projectId: of,
							why: pause.why,
							since,
							until,
						})
						.onConflictDoUpdate({
							target: [memoryNotePause.deviceId, memoryNotePause.id],
							set: { why: pause.why, until },
						})
						.run();
					stored++;
				}
			});
			return { stored, refused };
		},
		paused() {
			const now = clock();
			const rows = db
				.select({ pause: memoryNotePause })
				.from(memoryNotePause)
				.innerJoin(memoryDevice, eq(memoryDevice.id, memoryNotePause.deviceId))
				.where(
					and(
						isNull(memoryDevice.revokedAt),
						or(
							gt(memoryNotePause.until, now),
							and(
								isNull(memoryNotePause.until),
								gt(memoryNotePause.since, now - OPEN_MS),
							),
						),
					),
				)
				.orderBy(desc(memoryNotePause.since))
				.all();
			const seen = new Set<string>();
			return rows.flatMap(({ pause }) => {
				if (seen.has(pause.deviceId)) return [];
				seen.add(pause.deviceId);
				return [pauseOf(pause)];
			});
		},
		usage({ from, to }, zone) {
			const days = (Date.parse(to) - Date.parse(from)) / DAY_MS;
			if (!(days >= 0) || days >= MEMORY_NOTE_USAGE_DAYS)
				throw new NeoError(
					"INVALID",
					`Give two days, the first not after the second, at most ${MEMORY_NOTE_USAGE_DAYS} apart`,
				);
			const start = dayStartIn(from, zone, 0);
			const end = dayStartIn(
				new Date(Date.parse(to) + DAY_MS).toISOString().slice(0, 10),
				zone,
				0,
			);
			const sums = new Map<string, MemoryNoteUsage["calls"][number]>();
			for (const call of db
				.select()
				.from(memoryNoteCall)
				.where(and(gte(memoryNoteCall.at, start), lt(memoryNoteCall.at, end)))
				.orderBy(asc(memoryNoteCall.at))
				.all()) {
				const day = dayIn(call.at, zone, 0);
				const key = JSON.stringify([
					day,
					call.deviceId,
					call.projectId,
					call.plan,
				]);
				const sum = sums.get(key) ?? {
					day,
					device: call.deviceId,
					project: call.projectId,
					plan: call.plan,
					calls: 0,
					input: 0,
					output: 0,
				};
				sum.calls++;
				sum.input += call.inputTokens;
				sum.output += call.outputTokens;
				sums.set(key, sum);
			}
			const pauses = db
				.select()
				.from(memoryNotePause)
				.where(
					and(
						lt(memoryNotePause.since, end),
						or(
							isNull(memoryNotePause.until),
							gte(memoryNotePause.until, start),
						),
					),
				)
				.orderBy(desc(memoryNotePause.since))
				.all()
				.map(pauseOf);
			const written = db
				.select({
					notes: count(),
					sessions: countDistinct(memoryRunningNote.sessionId),
				})
				.from(memoryRunningNote)
				.where(
					and(
						eq(memoryRunningNote.madeBy, "computer"),
						gte(memoryRunningNote.at, start),
						lt(memoryRunningNote.at, end),
					),
				)
				.get();
			return {
				calls: [...sums.values()],
				pauses,
				notes: written?.notes ?? 0,
				sessions: written?.sessions ?? 0,
			};
		},
		forget(what, before) {
			if (what.by === "age") return;
			for (const [table, at] of [
				[memoryNoteCall, memoryNoteCall.at],
				[memoryNotePause, memoryNotePause.since],
			] as const)
				db.delete(table)
					.where(
						and(
							lte(at, before),
							what.by === "device"
								? eq(table.deviceId, what.device)
								: undefined,
							what.by === "project"
								? eq(table.projectId, what.project)
								: undefined,
							what.by === "project" && what.devices
								? inArray(table.deviceId, what.devices)
								: undefined,
						),
					)
					.run();
		},
	};
}
