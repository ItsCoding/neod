import {
	type ActivityEvent,
	ActivityEventInput,
	type ActivityEventsInput,
	ActivityKey,
} from "@neo/shared";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { activityEvent } from "../db/schema.js";

// The events timeline's registry. Any module that has something worth a line in the timeline calls `push` (deploys, container
// restarts, VM state changes, backups, upgrades; the connectivity monitor pushes its outages the same way): see
// `ActivityEventSink`. Events are one plain line of text each, kept 30 days and at most `EVENT_CAP`.

const DAY_MS = 86_400_000;
export const EVENT_KEEP_MS = 30 * DAY_MS;
export const EVENT_CAP = 5000;
const PRUNE_EVERY_MS = 10 * 60_000;
const MAX_TITLE = 160;
const MAX_DETAIL = 400;

/**
 * What other modules hold: the one method they call. It never throws, so a failing timeline cannot break a deploy or a probe.
 * Returns whether a new row was stored (false for a repeat of a `dedupeKey` or for input that is not an event).
 */
export interface ActivityEventSink {
	push(event: ActivityEventInput): boolean;
	/** Replaces the detail line of the event stored under `dedupeKey` (a source that counts repeats). Never throws. */
	amend?(dedupeKey: string, detail: string): void;
}

/** One line: control characters and line breaks become spaces, long text is cut. */
const oneLine = (text: string, max: number): string => {
	const flat = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export interface ActivityEventsOptions {
	db: Db;
	clock?: () => number;
	onError?: (error: unknown) => void;
}

export class ActivityEvents implements ActivityEventSink {
	readonly #db: Db;
	readonly #clock: () => number;
	readonly #onError: (error: unknown) => void;
	readonly #listeners = new Set<(event: ActivityEvent) => void>();
	#lastPrune = 0;

	constructor(options: ActivityEventsOptions) {
		this.#db = options.db;
		this.#clock = options.clock ?? Date.now;
		this.#onError = options.onError ?? ((error) => console.error(error));
	}

	push(input: ActivityEventInput): boolean {
		try {
			// A subject that is not a usable key (a name with a control character) is dropped, the event itself is kept.
			const subjectOk =
				input.subjectKey !== null &&
				input.subjectKey !== undefined &&
				ActivityKey.safeParse(input.subjectKey).success;
			const parsed = ActivityEventInput.safeParse({
				...input,
				subjectKind: subjectOk ? input.subjectKind : null,
				subjectKey: subjectOk ? input.subjectKey : null,
				title: oneLine(String(input.title ?? ""), MAX_TITLE),
				detail:
					input.detail === null || input.detail === undefined
						? null
						: oneLine(String(input.detail), MAX_DETAIL),
			});
			if (!parsed.success) {
				this.#onError(new Error("activity event refused: not valid"));
				return false;
			}
			const e = parsed.data;
			const result = this.#db
				.insert(activityEvent)
				.values({
					ts: e.at,
					kind: e.kind,
					severity: e.severity,
					title: e.title,
					detail: e.detail,
					subjectKind: e.subjectKind,
					subjectKey: e.subjectKey,
					source: e.source,
					dedupeKey: e.dedupeKey,
				})
				.onConflictDoNothing()
				.run();
			if (result.changes === 0) return false;
			this.#prune();
			const stored: ActivityEvent = {
				id: Number(result.lastInsertRowid),
				at: e.at,
				kind: e.kind,
				severity: e.severity,
				title: e.title,
				detail: e.detail,
				subjectKind: e.subjectKind,
				subjectKey: e.subjectKey,
				source: e.source,
			};
			for (const listener of this.#listeners) {
				try {
					listener(stored);
				} catch (error) {
					this.#onError(error);
				}
			}
			return true;
		} catch (error) {
			this.#onError(error);
			return false;
		}
	}

	amend(dedupeKey: string, detail: string): void {
		try {
			this.#db
				.update(activityEvent)
				.set({ detail: oneLine(String(detail), MAX_DETAIL) })
				.where(eq(activityEvent.dedupeKey, dedupeKey))
				.run();
		} catch (error) {
			this.#onError(error);
		}
	}

	/** Calls `listener` with each event stored from now on. */
	subscribe(listener: (event: ActivityEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	/** Newest first. A subject narrows to one entity's own events. */
	list(input: ActivityEventsInput = {}): ActivityEvent[] {
		const limit = Math.min(200, Math.max(1, input.limit ?? 50));
		const filters = [
			input.since === undefined
				? undefined
				: gte(activityEvent.ts, input.since),
			input.subjectKind === undefined
				? undefined
				: eq(activityEvent.subjectKind, input.subjectKind),
			input.subjectKey === undefined
				? undefined
				: eq(activityEvent.subjectKey, input.subjectKey),
		].filter((f) => f !== undefined);
		return this.#db
			.select()
			.from(activityEvent)
			.where(filters.length > 0 ? and(...filters) : undefined)
			.orderBy(desc(activityEvent.ts), desc(activityEvent.id))
			.limit(limit)
			.all()
			.map((row) => ({
				id: row.id,
				at: row.ts,
				kind: row.kind as ActivityEvent["kind"],
				severity: row.severity,
				title: row.title,
				detail: row.detail,
				subjectKind: row.subjectKind as ActivityEvent["subjectKind"],
				subjectKey: row.subjectKey,
				source: row.source,
			}));
	}

	#prune(): void {
		const now = this.#clock();
		if (now - this.#lastPrune < PRUNE_EVERY_MS) return;
		this.#lastPrune = now;
		this.#db
			.delete(activityEvent)
			.where(lt(activityEvent.ts, now - EVENT_KEEP_MS))
			.run();
		this.#db
			.delete(activityEvent)
			.where(
				sql`${activityEvent.id} <= coalesce((select id from activity_event order by id desc limit 1 offset ${EVENT_CAP}), 0)`,
			)
			.run();
	}
}
