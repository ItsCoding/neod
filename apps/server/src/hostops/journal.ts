import type { HelperClient } from "@neo/host";
import {
	type BoxId,
	type BoxView,
	type JournalBoots,
	type JournalEntry,
	type JournalPage,
	type JournalReadArgs,
	NeoError,
} from "@neo/shared";
import { mismatchWords } from "../boxes/mismatch.js";
import { plainText } from "../helper/log-redact.js";

// The system's log of this server and of a box, for the page. The root helper of that computer reads it and takes the secrets out; here
// only the asking is arranged: the helper takes two readings at once and five a second, and a page that follows the log asks every two
// seconds, so equal questions share an answer and the others wait for their turn. A reading that nobody waits for any more leaves the
// queue or is stopped, so that it does not hold up the one that is wanted. Nothing of a log is stored.

/** What the helper takes (`LIMITS.journalAtOnce`, `journalPerSecond`), with a little left for the ones neod does not know of. */
const AT_ONCE = 2;
const APART_MS = 220;
const WAITING_MAX = 12;
/** Two pages that follow the same log ask at slightly different moments. */
const SHARE_MS = 1000;
/** The starts of a computer change with a restart only. */
const BOOTS_MS = 15_000;

export interface JournalReaderDeps {
	boxes(): BoxView[];
	helper(box: BoxId): Pick<HelperClient, "call">;
}

interface Shared {
	/** Until when it is handed out; null while it is on its way. */
	at: number | null;
	answer: Promise<unknown>;
	/** Who still waits for it. */
	askers: number;
	stop: AbortController;
}

const givenUp = () => new NeoError("UNAVAILABLE", "The request was given up");

interface Lane {
	active: number;
	/** When the last one began. */
	begun: number;
	waiting: (() => void)[];
	timer: ReturnType<typeof setTimeout> | undefined;
}

/** What a box sent is shown on this server's page: its helper cleaned it, and what cannot be shown does not get through here either. */
const clean = (text: string): string => plainText(text).replaceAll("\n", " ");
const shown = (entry: JournalEntry): JournalEntry => ({
	...entry,
	unit: entry.unit === null ? null : clean(entry.unit),
	identifier: entry.identifier === null ? null : clean(entry.identifier),
	message: clean(entry.message),
});

export class JournalReader {
	private readonly lanes = new Map<BoxId, Lane>();
	private readonly answers = new Map<string, Shared>();

	constructor(private readonly d: JournalReaderDeps) {}

	/** `signal`: the page that asked is gone, or wants something else now. */
	async read(
		box: BoxId,
		args: JournalReadArgs,
		signal?: AbortSignal,
	): Promise<JournalPage> {
		this.mustAnswer(box);
		const page = await this.shared(
			`${box} read ${key(args)}`,
			SHARE_MS,
			(stop) =>
				this.turn(box, stop, () =>
					this.d.helper(box).call("journal.read", args, { signal: stop }),
				),
			signal,
		);
		return { ...page, entries: page.entries.map(shown) };
	}

	async boots(box: BoxId, signal?: AbortSignal): Promise<JournalBoots> {
		this.mustAnswer(box);
		return this.shared(
			`${box} boots`,
			BOOTS_MS,
			(stop) =>
				this.turn(box, stop, () =>
					this.d.helper(box).call("journal.boots", {}, { signal: stop }),
				),
			signal,
		);
	}

	private mustAnswer(id: BoxId): void {
		if (id === "local") return;
		const box = this.d.boxes().find((b) => b.id === id);
		if (!box) throw new NeoError("NOT_FOUND", "There is no such box");
		if (box.link === "online") return;
		throw new NeoError(
			"UNAVAILABLE",
			box.link === "mismatch"
				? `${mismatchWords(box)}, so its log cannot be read now.`
				: `${box.name} does not answer, so its log cannot be read.`,
		);
	}

	/**
	 * Equal questions get one answer, while it is on its way and for a moment after. A failure is not kept. When the last one who waits
	 * gives up, the reading is stopped.
	 */
	private shared<T>(
		name: string,
		ms: number,
		ask: (stop: AbortSignal) => Promise<T>,
		signal: AbortSignal | undefined,
	): Promise<T> {
		if (signal?.aborted) return Promise.reject(givenUp());
		const now = performance.now();
		for (const [other, { at }] of this.answers)
			if (at !== null && now >= at) this.answers.delete(other);
		const there = this.answers.get(name);
		if (there) return this.wait(name, there, signal);
		const stop = new AbortController();
		const kept: Shared = {
			at: null,
			answer: ask(stop.signal),
			askers: 0,
			stop,
		};
		this.answers.set(name, kept);
		kept.answer.then(
			() => {
				kept.at = performance.now() + ms;
			},
			() => {
				if (this.answers.get(name) === kept) this.answers.delete(name);
			},
		);
		return this.wait(name, kept, signal);
	}

	private wait<T>(
		name: string,
		kept: Shared,
		signal: AbortSignal | undefined,
	): Promise<T> {
		kept.askers += 1;
		const answer = kept.answer as Promise<T>;
		if (!signal) return answer;
		return new Promise<T>((resolve, reject) => {
			const leave = () => {
				kept.askers -= 1;
				reject(givenUp());
				if (kept.askers > 0 || kept.at !== null) return;
				// the next one who asks the same gets a reading of its own, not this one that ends
				if (this.answers.get(name) === kept) this.answers.delete(name);
				kept.stop.abort();
			};
			signal.addEventListener("abort", leave, { once: true });
			answer
				.then(resolve, reject)
				.finally(() => signal.removeEventListener("abort", leave));
		});
	}

	private async turn<T>(
		box: BoxId,
		stop: AbortSignal,
		work: () => Promise<T>,
	): Promise<T> {
		let lane = this.lanes.get(box);
		if (!lane) {
			lane = {
				active: 0,
				begun: Number.NEGATIVE_INFINITY,
				waiting: [],
				timer: undefined,
			};
			this.lanes.set(box, lane);
		}
		if (lane.waiting.length >= WAITING_MAX)
			throw new NeoError(
				"UNAVAILABLE",
				"Too many log reads at once. Try again in a moment.",
			);
		const mine = lane;
		await new Promise<void>((resolve, reject) => {
			const leave = () => {
				mine.waiting = mine.waiting.filter((other) => other !== go);
				reject(givenUp());
			};
			const go = () => {
				stop.removeEventListener("abort", leave);
				resolve();
			};
			stop.addEventListener("abort", leave, { once: true });
			mine.waiting.push(go);
			this.next(mine);
		});
		try {
			return await work();
		} finally {
			mine.active -= 1;
			this.next(mine);
		}
	}

	private next(lane: Lane): void {
		if (lane.waiting.length === 0 || lane.active >= AT_ONCE || lane.timer)
			return;
		const wait = lane.begun + APART_MS - performance.now();
		if (wait > 0) {
			lane.timer = setTimeout(() => {
				lane.timer = undefined;
				this.next(lane);
			}, wait);
			lane.timer.unref?.();
			return;
		}
		lane.active += 1;
		lane.begun = performance.now();
		lane.waiting.shift()?.();
		this.next(lane);
	}
}

/** The same question whatever order its parts come in. */
const key = (args: JournalReadArgs): string =>
	JSON.stringify(Object.entries(args).sort(([a], [b]) => (a < b ? -1 : 1)));
