import { createRemoteActivity, type RemoteActivity } from "@neo/host";
import {
	type ActivityBoxState,
	type ActivityBoxView,
	type BoxActivityReading,
	type BoxId,
	compareRelease,
	NeoError,
} from "@neo/shared";
import type { BoxService } from "../boxes/service.js";
import type { Db } from "../db/open.js";
import {
	activityBoxMetric,
	activityBoxSample,
	processBoxRecorded,
} from "../db/schema.js";
import type { Timers } from "../metrics/service.js";
import { ActivityCollector } from "./collector.js";
import { HardwareCollector } from "./hardware.js";
import { MetricStore } from "./metric-store.js";
import { ActivityService } from "./service.js";
import { ActivityStore, forgetBoxActivity } from "./store.js";

// Activity of the second boxes. Each box has an Activity service of its own, with its own collectors and stores, its own
// timer and the same cadence as this server's: nothing of one computer can show as another's, and a box that is slow or
// hangs holds up its own rounds only. A round asks the box once, on the control connection that is open anyway, and at
// most one question is open at a time.
//
// A box that is away is not asked and nothing is stored for it: the history has a hole. What a box sends is checked by
// the connection (`BoxActivityReading`); an answer that does not fit is as good as none.

/** The System tab's facts are asked of a box this often. */
const FACTS_MS = 30_000;
/**
 * After this long without a reading (three idle rounds) a box counts as away, and the next reading as a first one: rates
 * over the hole would be an average nobody measured.
 */
export const BOX_SILENCE_MS = 90_000;

export interface BoxActivityDeps {
	db: Db;
	boxes: Pick<BoxService, "list" | "connection" | "onChange">;
	/** The panel's clock: what saved rows and "since" carry. */
	clock: () => number;
	timers?: Timers | undefined;
	onError(error: unknown): void;
}

interface Entry {
	id: BoxId;
	service: ActivityService;
	store: ActivityStore;
	metrics: MetricStore;
	collector: ActivityCollector;
	hardware: HardwareCollector;
	remote: RemoteActivity;
	/** The panel's time of the last good reading of this run. */
	lastAt: number | null;
	/** The box's monotonic clock at it. */
	monotonic: number;
	/** When the facts were last asked for; null: with the next round. */
	factsAt: number | null;
	/** The connection was gone, or nothing came for too long: the next reading is a first one. */
	lost: boolean;
	/** The box said it does not know the question. */
	unknown: boolean;
	removed: boolean;
}

/**
 * Removes the rows of boxes that are not there any more: removed while this server was not running, or while Activity was
 * switched off.
 */
export function forgetRemovedBoxes(
	deps: Pick<BoxActivityDeps, "db" | "boxes" | "onError">,
): void {
	const { db, boxes } = deps;
	try {
		const kept = new Set<string>(boxes.list().map((b) => b.id));
		const stored = new Set<string>();
		for (const table of [
			activityBoxSample,
			activityBoxMetric,
			processBoxRecorded,
		])
			for (const row of db.selectDistinct({ box: table.box }).from(table).all())
				stored.add(row.box);
		for (const box of stored) if (!kept.has(box)) forgetBoxActivity(db, box);
	} catch (error) {
		deps.onError(error);
	}
}

export class BoxActivity {
	readonly #deps: BoxActivityDeps;
	readonly #entries = new Map<string, Entry>();
	#off: (() => void) | undefined;
	#started = false;

	constructor(deps: BoxActivityDeps) {
		this.#deps = deps;
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		forgetRemovedBoxes(this.#deps);
		this.boxesChanged();
		for (const entry of this.#entries.values()) entry.service.start();
		this.#off = this.#deps.boxes.onChange(() => this.boxesChanged());
	}

	stop(): void {
		this.#started = false;
		this.#off?.();
		this.#off = undefined;
		for (const entry of this.#entries.values()) entry.service.stop();
	}

	/** A box was added, removed, or its connection changed. */
	boxesChanged(): void {
		const boxes = this.#deps.boxes.list().filter((b) => b.id !== "local");
		for (const view of boxes) {
			const entry = this.#entries.get(view.id);
			if (!entry) {
				const made = this.#make(view.id);
				this.#entries.set(view.id, made);
				if (this.#started) made.service.start();
			} else if (view.link !== "online") this.#lose(entry);
		}
		for (const [id, entry] of this.#entries) {
			if (boxes.some((b) => b.id === id)) continue;
			entry.removed = true;
			entry.service.stop();
			this.#entries.delete(id);
			try {
				forgetBoxActivity(this.#deps.db, id);
			} catch (error) {
				this.#deps.onError(error);
			}
		}
	}

	/** The Activity service of a box; NOT_FOUND for a box there is not. */
	for(box: BoxId): ActivityService {
		return this.#entry(box).service;
	}

	/** Whether a box's numbers are current, and since when they are not. */
	state(box: BoxId): Omit<ActivityBoxView, "box" | "name" | "color"> {
		const entry = this.#entry(box);
		const views = this.#deps.boxes.list();
		const view = views.find((b) => b.id === box);
		if (!view) throw new NeoError("NOT_FOUND", "There is no such box");
		const saved = entry.store.newestAt();
		const lastAt =
			entry.lastAt === null ? saved : Math.max(entry.lastAt, saved ?? 0);
		const base = { lastAt };
		// the box service's own `since` is the start of this server for a box that was away already
		const gone = () => Math.min(view.since, lastAt ?? view.since);

		if (view.link === "mismatch" || (view.link === "online" && entry.unknown)) {
			const release = views.find((b) => b.id === "local")?.release;
			const newer =
				release && view.release && compareRelease(view.release, release) > 0;
			return {
				...base,
				state: "old" satisfies ActivityBoxState,
				since: view.since,
				...(view.update ? { update: view.update } : {}),
				...(newer ? { newer: true as const } : {}),
			};
		}
		if (view.link !== "online")
			return { ...base, state: "away", since: gone() };
		const heard = Math.max(view.since, entry.lastAt ?? 0);
		return this.#deps.clock() - heard > BOX_SILENCE_MS
			? { ...base, state: "away", since: lastAt ?? view.since }
			: { ...base, state: "live", since: null };
	}

	#entry(box: BoxId): Entry {
		const entry = this.#entries.get(box);
		if (!entry) throw new NeoError("NOT_FOUND", "There is no such box");
		return entry;
	}

	#make(id: BoxId): Entry {
		const { db, clock, timers, onError } = this.#deps;
		const remote = createRemoteActivity();
		const collector = new ActivityCollector({
			activity: remote.activity,
			docker: remote.docker,
			vm: remote.vm,
			off: remote.off,
			cpuCount: () => remote.cpuCount() || 1,
			clock,
		});
		const hardware = new HardwareCollector({
			hardware: remote.hardware,
			helper: remote.helper,
			// the power counters and their pauses go by the box's monotonic clock, what is shown by this server's
			clock: remote.monotonic,
			liveAt: clock,
		});
		const store = new ActivityStore({ db, box: id, clock, onError });
		const metrics = new MetricStore({ db, box: id, clock, onError });
		const entry: Entry = {
			id,
			store,
			metrics,
			collector,
			hardware,
			remote,
			lastAt: null,
			monotonic: 0,
			factsAt: null,
			lost: true,
			unknown: false,
			removed: false,
			service: new ActivityService({
				collector,
				store,
				hardware: { collector: hardware, store: metrics },
				host: remote.host,
				facts: remote.activity.facts,
				beforeRound: () => this.#read(entry),
				clock,
				timers,
				onError,
			}),
		};
		return entry;
	}

	/** The box is not there: what is added up is written as it is, and nothing old is shown as current. */
	#lose(entry: Entry): void {
		entry.unknown = false;
		if (entry.lost) return;
		entry.lost = true;
		entry.store.interrupt();
		entry.metrics.interrupt();
		entry.remote.clear();
		entry.service.forget();
		entry.factsAt = null;
	}

	/** One round's question to the box. */
	async #read(entry: Entry): Promise<"ok" | "first" | "skip"> {
		const view = this.#deps.boxes.list().find((b) => b.id === entry.id);
		if (view?.link !== "online") {
			this.#lose(entry);
			return "skip";
		}
		const clock = this.#deps.clock;
		const facts = entry.factsAt === null || clock() - entry.factsAt >= FACTS_MS;
		let reading: BoxActivityReading;
		try {
			reading = await this.#ask(entry.id, facts);
		} catch (error) {
			// a box of the same release that does not know the question; anything else is a round without an answer
			entry.unknown = error instanceof NeoError && error.code === "INVALID";
			return "skip";
		}
		const now = clock();
		const there = this.#deps.boxes.list().find((b) => b.id === entry.id);
		if (entry.removed || there?.link !== "online") return "skip";
		const fresh =
			entry.lost ||
			entry.lastAt === null ||
			now - entry.lastAt > BOX_SILENCE_MS ||
			// the box's clock of rates started again
			reading.monotonicMs < entry.monotonic;
		if (fresh) {
			entry.store.interrupt();
			entry.metrics.interrupt();
			entry.collector.reset();
			entry.hardware.reset();
		}
		entry.lost = false;
		entry.unknown = false;
		entry.lastAt = now;
		entry.monotonic = reading.monotonicMs;
		if (facts) entry.factsAt = now;
		entry.remote.take(reading, now);
		return fresh ? "first" : "ok";
	}

	async #ask(box: BoxId, facts: boolean): Promise<BoxActivityReading> {
		return await this.#deps.boxes
			.connection(box)
			.request("activity.read", { facts });
	}
}
