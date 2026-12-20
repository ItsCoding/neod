// The state of one sleeping target (scale-to-zero spec 4 and 8). No Docker, Caddy or database here: `SleepHost` is
// everything it may do, so each rule is testable with a clock in hand.
//
//   awake -> sleeping (routes to the waker first, then stop or pause) -> asleep -> waking -> awake
//
// A failed wake is `asleep` with `lastError`: the next request tries again. `stopped` is a stack somebody else stopped:
// it is left alone, and its routes are the normal ones.
import {
	NeoError,
	type SleepSettings,
	type SleepState,
	type SleepWakePolicy,
} from "@neo/shared";

export type { SleepSettings, SleepState };
export type WakePolicy = SleepWakePolicy;

export type SleepTier =
	| "public"
	| "public-access"
	| "lan"
	| "tailnet"
	| "owner"
	| "automation"
	| "idle"
	| "outside";
export type SleepEventName =
	| "slept"
	| "woke"
	| "wake-failed"
	| "wake-refused"
	| "sleep-failed"
	| "started"
	| "stopped";
export type PowerAction = "stop" | "pause" | "start" | "unpause";

export interface SleepRecord {
	settings: SleepSettings;
	state: SleepState;
	stateSince: number;
	lastActivityAt: number;
	keepUntil: number;
	lastError: string | null;
}

export interface SleepEventRow {
	at: number;
	event: SleepEventName;
	tier: SleepTier;
	durationMs: number;
}

export interface SleepHost {
	now(): number;
	/** A job of the stack runs, or its settings are being saved. */
	busy(): boolean;
	containers(): Promise<{ running: number; paused: number }>;
	/** Throws when it did not work. */
	power(action: PowerAction): Promise<void>;
	/** The upstream of `slot` (any of the stack's, when absent) answers. */
	ready(slot?: string): Promise<boolean>;
	delay(ms: number): Promise<void>;
	/** Puts the gate in step with `dormant` (a marker file, no reload); false when it could not. */
	reroute(): Promise<boolean>;
	/** A request in flight, an attached terminal: somebody uses the stack right now. */
	inUse(): Promise<boolean>;
	/** Sleep is still allowed (published, deployed, no draft waiting, no auto deploy). */
	eligible(): Promise<boolean>;
	save(record: SleepRecord): void;
	/** `detail`: why (the Activity line says it; the history keeps no text). */
	event(event: SleepEventRow, detail?: string): void;
	/** The history since `at`. */
	events(at: number): SleepEventRow[];
}

export const WAKES_PER_HOUR = 12;
const HOUR = 3_600_000;
const POLL_MS = 500;
/**
 * After neo's own stop or pause did not report success, a stack that is found stopped (or paused) is still neo's work, not
 * somebody else's: the job may have ended after the sleep was given up.
 */
const OWN_POWER_MS = 2 * 60_000;

/** The text of an error for the owner: one line of printable text, capped. */
function cleaned(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return (
		text
			// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is taken out
			.replace(/[\u0000-\u001f\u007f]+/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 200)
	);
}

/** Whether the containers are as `action` leaves them. */
function reached(
	action: "stop" | "pause",
	c: { running: number; paused: number },
): boolean {
	return action === "stop"
		? c.running === 0 && c.paused === 0
		: c.running === 0 && c.paused > 0;
}

/** What a request for a sleeping stack can get: it is up, it must wait, it will not be woken, or the wake's outcome. */
export type Demand = "awake" | "busy" | "limited" | Promise<boolean>;

interface Deferred {
	promise: Promise<boolean>;
	resolve(ok: boolean): void;
}
function deferred(): Deferred {
	let resolve!: (ok: boolean) => void;
	const promise = new Promise<boolean>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

export class Sleeper {
	/** The sleep or wake that runs now. */
	private operation: Promise<void> | undefined;
	private wakeResult: Deferred | undefined;
	/** A request that arrived while the stack was going to sleep. */
	private queued: { slot: string; tier: SleepTier; result: Deferred } | null =
		null;
	/** Counts the actions of others: an operation that started before one of them changes nothing any more. */
	private generation = 0;
	/** Actions of others that are running. */
	private others = 0;
	private dirty = false;
	/** Wakes are refused until then (the hourly limit), without asking the history again. */
	private limitedUntil = 0;
	/** When neo's own stop or pause last ended without success, and for whom; see `OWN_POWER_MS`. */
	private ownPowerFailed: { at: number; tier: "idle" | "owner" } | null = null;

	constructor(
		readonly record: SleepRecord,
		private readonly host: SleepHost,
	) {
		// neo stopped in the middle: the routes go (or stay) on the waker, and a tick or a request sorts it out
		if (record.state === "sleeping" || record.state === "waking")
			record.state = "asleep";
		// the idle time starts again, so that streams and counters of a running app have time to be seen
		record.lastActivityAt = host.now();
	}

	get pending(): Promise<void> | undefined {
		return this.operation;
	}

	/** The gate stands in front of the app. */
	get dormant(): boolean {
		return ["sleeping", "asleep", "waking"].includes(this.record.state);
	}

	touch(at: number): void {
		if (at <= this.record.lastActivityAt) return;
		this.record.lastActivityAt = at;
		this.dirty = true;
	}

	private set(state: SleepState): void {
		if (this.record.state !== state) this.record.stateSince = this.host.now();
		this.record.state = state;
		this.save();
	}

	private save(): void {
		this.dirty = false;
		this.host.save(this.record);
	}

	private note(
		event: SleepEventName,
		tier: SleepTier,
		durationMs = 0,
		detail?: string,
	): void {
		this.host.event({ at: this.host.now(), event, tier, durationMs }, detail);
	}

	/** Keep awake for one hour from now. */
	keep(): void {
		this.record.keepUntil = this.host.now() + HOUR;
		this.record.lastActivityAt = this.host.now();
		this.save();
	}

	/** Once a minute or so: flush what was seen, find what others did, and fall asleep when everything was quiet. */
	async tick(): Promise<void> {
		if (this.operation || this.others) return;
		const { host, record } = this;
		if (host.busy()) {
			this.touch(host.now());
			return;
		}
		if (this.dirty) this.save();
		const version = this.generation;
		const { running, paused } = await host.containers();
		if (this.operation || version !== this.generation || host.busy()) return;

		if (record.state === "asleep") {
			// restart policies after a reboot, the Docker page, or an app that only now finished a slow start
			if (running === 0 || !(await host.ready())) return;
			if (this.operation || version !== this.generation) return;
			await this.awake("started", "outside");
			return;
		}
		if (record.state === "stopped") {
			if (running > 0) await this.awake("started", "outside");
			return;
		}
		const own = this.ownPowerFailed;
		if (
			own &&
			host.now() - own.at < OWN_POWER_MS &&
			reached(record.settings.mode === "pause" ? "pause" : "stop", {
				running,
				paused,
			})
		) {
			// neo's own stop, which ended after the sleep was given up: the gate goes back
			await this.settleAsleep(own.tier, true);
			return;
		}
		if (running === 0 && paused === 0) {
			this.set("stopped");
			this.note("stopped", "outside");
			return;
		}
		if (await host.inUse()) {
			this.touch(host.now());
			return;
		}
		const now = host.now();
		if (record.keepUntil > now) return;
		if (now - record.lastActivityAt < record.settings.idleMinutes * 60_000)
			return;
		if (!(await host.eligible())) return;
		if (
			this.operation ||
			version !== this.generation ||
			host.busy() ||
			record.state !== "awake" ||
			host.now() - record.lastActivityAt < record.settings.idleMinutes * 60_000
		)
			return;
		this.startSleep("idle");
	}

	private async awake(event: SleepEventName, tier: SleepTier): Promise<void> {
		this.record.lastError = null;
		this.record.lastActivityAt = this.host.now();
		const was = this.dormant;
		this.ownPowerFailed = null;
		this.set("awake");
		this.note(event, tier);
		if (was) await this.host.reroute();
	}

	/** The stack is stopped or paused by neo's own sleep: the gate stays on (`reroute`: it was taken away since). */
	private async settleAsleep(
		tier: "idle" | "owner",
		reroute: boolean,
	): Promise<void> {
		this.record.lastError = null;
		this.ownPowerFailed = null;
		this.set("asleep");
		this.note("slept", tier);
		if (reroute) await this.host.reroute();
	}

	/** The owner's Sleep now. */
	async sleep(tier: "owner"): Promise<void> {
		if (
			this.operation ||
			this.others ||
			this.host.busy() ||
			this.record.state !== "awake"
		)
			throw new NeoError("CONFLICT", "The stack is busy or is not awake.");
		if (await this.host.inUse())
			throw new NeoError(
				"CONFLICT",
				"The stack is in use: a request or a terminal is open.",
			);
		if (this.operation || this.record.state !== "awake") return;
		this.startSleep(tier);
	}

	private startSleep(tier: "idle" | "owner"): void {
		const { host, record } = this;
		const version = this.generation;
		const current = () => version === this.generation;
		const action = record.settings.mode === "pause" ? "pause" : "stop";
		const previous = record.lastError;
		const giveUp = async (error: string | null) => {
			record.lastError = error;
			record.lastActivityAt = host.now();
			this.set("awake");
			if (error && error !== previous)
				this.note("sleep-failed", tier, 0, error);
			await host.reroute();
		};
		record.keepUntil = 0;
		this.set("sleeping");
		this.operation = (async () => {
			// routes first: whatever arrives from now on waits in the waker
			if (!(await host.reroute())) {
				if (current())
					await giveUp("The marker of the stack's gate could not be written.");
				return;
			}
			if (!current()) return;
			// a request that was already on its way when the routes changed
			if (await host.inUse()) {
				if (current()) await giveUp(null);
				return;
			}
			if (!current()) return;
			try {
				await host.power(action);
			} catch (error) {
				if (!current()) return;
				this.ownPowerFailed = { at: host.now(), tier };
				// the outcome of the job is not the state of the containers: they say whether it worked after all
				const found = await host.containers().catch(() => null);
				if (!current()) return;
				if (found && reached(action, found)) {
					await this.settleAsleep(tier, false);
					return;
				}
				const why = cleaned(error);
				await giveUp(
					why
						? `The stack did not ${action}: ${why}`
						: `The stack did not ${action}.`,
				);
				return;
			}
			if (!current()) return;
			await this.settleAsleep(tier, false);
		})().finally(() => {
			this.operation = undefined;
			const next = this.queued;
			this.queued = null;
			if (!next) return;
			if (!current()) next.result.resolve(false);
			else if (record.state === "awake") next.result.resolve(true);
			else if (host.busy()) next.result.resolve(false);
			else this.startWake(next.slot, next.tier, next.result);
		});
	}

	/** A visitor's request for the dormant stack. */
	demand(slot: string, tier: SleepTier): Demand {
		const { record, host } = this;
		if (record.state === "awake" || record.state === "stopped") return "awake";
		if (record.state === "waking" && this.wakeResult)
			return this.wakeResult.promise;
		if (this.others) return "busy";
		// refused a moment ago: nothing to read from the history again before the oldest of the wakes ages out
		if (host.now() < this.limitedUntil) return "limited";
		if (record.state === "sleeping") {
			this.queued ??= { slot, tier, result: deferred() };
			return this.queued.result.promise;
		}
		if (this.operation || host.busy()) return "busy";
		const recent = host.events(host.now() - HOUR);
		const automatic = recent.filter(
			(e) =>
				(e.event === "woke" || e.event === "wake-failed") && e.tier !== "owner",
		);
		if (automatic.length >= WAKES_PER_HOUR) {
			const oldest = automatic
				.map((e) => e.at)
				.sort((a, b) => a - b)
				.at(-WAKES_PER_HOUR) as number;
			this.limitedUntil = oldest + HOUR;
			if (!recent.some((e) => e.event === "wake-refused"))
				this.note("wake-refused", tier);
			return "limited";
		}
		const result = deferred();
		this.startWake(slot, tier, result);
		return result.promise;
	}

	/** The owner's Wake now: never refused by the hourly limit, and not counted in it. */
	async wake(slot: string, tier: "owner"): Promise<void> {
		if (
			this.operation ||
			this.others ||
			this.host.busy() ||
			this.record.state !== "asleep"
		)
			throw new NeoError("CONFLICT", "The stack is busy or is not asleep.");
		this.startWake(slot, tier, deferred());
	}

	private startWake(slot: string, tier: SleepTier, result: Deferred): void {
		const { host, record } = this;
		const version = this.generation;
		const current = () => version === this.generation;
		const start = host.now();
		let step = "start";
		this.wakeResult = result;
		this.set("waking");
		this.operation = (async () => {
			const { running, paused } = await host.containers();
			if (!current()) return;
			if (paused > 0) {
				step = "unpause";
				await host.power("unpause");
			} else if (running === 0) await host.power("start");
			step = "answer";
			const until = host.now() + record.settings.readyTimeout * 1000;
			while (current()) {
				if (await host.ready(slot)) break;
				if (host.now() >= until) throw new Error("timeout");
				await host.delay(POLL_MS);
			}
			if (!current()) return;
			record.lastError = null;
			record.lastActivityAt = host.now();
			this.set("awake");
			this.note("woke", tier, host.now() - start);
			result.resolve(true);
			await host.reroute();
		})()
			.catch(() => {
				if (!current()) return;
				record.lastError =
					step === "answer"
						? `The app did not answer within ${record.settings.readyTimeout} seconds.`
						: `The stack did not ${step}.`;
				this.set("asleep");
				this.note("wake-failed", tier, host.now() - start);
				result.resolve(false);
			})
			.finally(() => {
				this.operation = undefined;
				this.wakeResult = undefined;
			});
	}

	/**
	 * Somebody else starts or stops the stack (the owner, an automation, a deploy). It wins over a sleep or a wake that
	 * runs now. Call the answer when the job ended.
	 */
	external(
		kind: "start" | "stop",
		tier: "owner" | "automation",
	): (ok: boolean) => Promise<void> {
		this.generation++;
		this.others++;
		this.wakeResult?.resolve(false);
		this.queued?.result.resolve(false);
		this.queued = null;
		const before = this.record.state;
		return async (ok) => {
			this.others--;
			if (this.others) return;
			if (ok && kind === "start") return this.awake("started", tier);
			if (ok) {
				const was = this.dormant;
				this.record.lastError = null;
				this.set("stopped");
				this.note("stopped", tier);
				if (was) await this.host.reroute();
				return;
			}
			// it failed: believe the containers
			const { running, paused } = await this.host.containers();
			this.record.lastActivityAt = this.host.now();
			if (running > 0 && paused === 0) this.set("awake");
			else this.set(before === "stopped" ? "stopped" : "asleep");
			await this.host.reroute();
		};
	}
}
