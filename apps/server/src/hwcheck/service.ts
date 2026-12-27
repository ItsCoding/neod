import { randomBytes } from "node:crypto";
import { readFile, statfs } from "node:fs/promises";
import {
	type AttentionItem,
	type BoxId,
	HW_NET_SECONDS,
	type HwCheckInput,
	type HwCompare,
	type HwDiskMode,
	type HwDrive,
	type HwHistoryInput,
	type HwNetworkResult,
	type HwPart,
	type HwPlan,
	type HwProgress,
	type HwResult,
	HwResult as HwResultSchema,
	type HwRun,
	type HwRunState,
	type HwStartInput,
	type HwUnitPart,
	type HwVerdict,
	hwDiskTestBytes,
	hwEstimateMinutes,
	hwMemoryTestBytes,
	hwMissingFor,
	hwOverallVerdict,
	NeoError,
} from "@neo/shared";
import { desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { hwCheck } from "../db/schema.js";
import { compareRuns } from "./compare.js";
import {
	HwCancelled,
	measureNetwork,
	type NetConn,
	type NetMeasure,
} from "./net.js";
import {
	buildResult,
	networkResult,
	parseReport,
	parseSmartText,
} from "./parse.js";
import {
	type BoxCall,
	type HwTarget,
	type LocalHelper,
	localTarget,
	remoteTarget,
} from "./target.js";

// The hardware check of a box (second box, phase 2, milestone 4). The service starts a check on this box or on another one through
// the helper (the fixed unit neo-hwcheck), follows it, parses its report, adds the network part that box 1 measures itself, and
// keeps the result so a box can be compared with itself and with the other box. One check per box at a time. It refuses while a
// backup, a move, an update or a disk job runs. The screens are not here (milestone 5).

const KEEP_PER_BOX = 50;
/** How long a box that did not confirm the start of a check may still show it (a helper that was busy starts it later). */
const LATE_START_MS = 150_000;
/** A cancel the unit is still running after is sent again this often. */
const CANCEL_RETRY_MS = 10_000;
/**
 * A check whose progress (part, percent, message) has not changed for this long is stopped. The script writes a message that
 * changes while a step works (memtester's position inside a test, apt's last line, every test file of the disk; see the head of
 * install/hwcheck/run.sh), so a long full test of a big slow disk or a memory test of an hour per test keeps changing it; a check
 * that does not change anything for this long is hanging (usually a program waiting for a drive that does not answer).
 */
const STUCK_MS = 30 * 60_000;
/** After the stop was asked for, how long the unit may still take before it is given up as hanging in the kernel. */
const STOP_WAIT_MS = 10 * 60_000;
/** How often a check that was given up as hanging is looked at again, to clear the notice when it is over. */
const HUNG_RECHECK_MS = 60_000;
/** What a box that is not this one can say about its memory: only how much it has; a guess of what is free. */
const MEMORY_RESERVE_GUESS = 1.5 * 1024 ** 3;

/** The boxes as this service sees them (the `BoxService` of milestone 1 of phase 1 fits). */
export interface HwBoxes {
	list(): Array<{
		id: BoxId;
		name: string;
		link: string;
		memoryBytes: number | null;
		diskFreeBytes: number | null;
	}>;
	connection(id: string): BoxCall & NetConn;
}

export interface HwcheckServiceDeps {
	db: Db;
	clock: () => number;
	/** This box's helper. */
	local: LocalHelper;
	boxes?: HwBoxes;
	/** Free memory and disk of this box for the plan (default: /proc/meminfo and `/var/lib`). */
	localFacts?: () => Promise<{
		memoryAvailableBytes: number | null;
		diskFreeBytes: number | null;
	}>;
	/** Why a check cannot start now because of something else that runs (a backup, a move, an update, a disk job), or null. */
	busy?: (box: BoxId) => Promise<string | null>;
	/**
	 * What of `busy` can be told without waiting. Asked again right before a check is written down, so that work which began
	 * while the box was looked at does not run beside it.
	 */
	busyNow?: (box: BoxId) => string | null;
	/** Machines running on a box; the check slows them down and the owner is told. */
	runningMachines?: (box: BoxId) => Promise<number>;
	pollMs?: number;
	/** How long a box may stay out of reach while it is followed before the check is given up (default 3 minutes). */
	lostMs?: number;
	/** How long the unit may take to show up after it was started (default 30 s). */
	startGraceMs?: number;
	/** The same after a start call that failed without saying no: the box may still start it (default 150 s). */
	lateStartMs?: number;
	netSeconds?: number;
	newId?: () => string;
	measure?: (
		conn: NetConn,
		seconds: number,
		signal: AbortSignal,
	) => Promise<NetMeasure>;
	/** How long a check may show no progress before it is stopped (default 30 minutes). */
	stuckMs?: number;
	/** How long a check that was asked to stop may still run before it is given up as hanging (default 10 minutes). */
	stopWaitMs?: number;
	onError?: (what: string, error: unknown) => void;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface Active {
	id: string;
	box: BoxId;
	boxName: string;
	parts: HwPart[];
	disk: HwDiskMode;
	startedAt: number;
	peer: { id: BoxId; name: string } | null;
	part: HwPart | null;
	percent: number;
	message: string;
	installing: boolean;
	abort: AbortController;
	done: Promise<void>;
}

type Row = typeof hwCheck.$inferSelect;

/** neod is stopping: the check goes on in its unit and is looked up again at the next start. */
class Stopped extends Error {
	constructor() {
		super("neod is stopping");
		this.name = "Stopped";
	}
}

const sleepDefault = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});

export class HwcheckService {
	private readonly active = new Map<BoxId, Active>();
	private readonly pollMs: number;
	private readonly lostMs: number;
	private readonly graceMs: number;
	private readonly netSeconds: number;
	private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	private stopped = false;
	private readonly stopCtl = new AbortController();
	private readonly stuckMs: number;
	private readonly stopWaitMs: number;
	/** Checks that hang in a program that cannot be stopped: not followed any more (nothing is held back), told to the owner. */
	private readonly hung = new Map<
		BoxId,
		{ run: string; boxName: string; minutes: number; timer: NodeJS.Timeout }
	>();

	constructor(private readonly d: HwcheckServiceDeps) {
		this.pollMs = d.pollMs ?? 2000;
		this.lostMs = d.lostMs ?? 180_000;
		this.graceMs = d.startGraceMs ?? 30_000;
		this.netSeconds = d.netSeconds ?? HW_NET_SECONDS;
		this.sleep = d.sleep ?? sleepDefault;
		this.stuckMs = d.stuckMs ?? STUCK_MS;
		this.stopWaitMs = d.stopWaitMs ?? STOP_WAIT_MS;
	}

	// ---- boxes and targets ----

	private boxOf(id: BoxId): {
		id: BoxId;
		name: string;
		online: boolean;
		reason: string | null;
	} {
		if (id === "local") {
			const own = this.d.boxes?.list().find((b) => b.id === "local");
			return {
				id,
				name: own?.name ?? "This server",
				online: true,
				reason: null,
			};
		}
		const found = this.d.boxes?.list().find((b) => b.id === id);
		if (!found) throw new NeoError("NOT_FOUND", "There is no such box");
		const online = found.link === "online";
		return {
			id,
			name: found.name,
			online,
			reason: online ? null : `${found.name} is not reachable right now`,
		};
	}

	private targetOf(id: BoxId): HwTarget {
		if (id === "local") return localTarget(this.d.local);
		if (!this.d.boxes) throw new NeoError("NOT_FOUND", "There is no such box");
		return remoteTarget(this.d.boxes.connection(id));
	}

	/** The box at the other end of the network part. */
	private peerOf(id: BoxId): { id: BoxId; name: string } | null {
		if (id !== "local") return { id, name: this.boxOf(id).name };
		const other = this.d.boxes
			?.list()
			.find((b) => b.id !== "local" && b.link === "online");
		return other ? { id: other.id, name: other.name } : null;
	}

	// ---- plan ----

	private async facts(id: BoxId): Promise<{
		memoryAvailableBytes: number | null;
		memoryEstimated: boolean;
		diskFreeBytes: number | null;
	}> {
		if (id === "local") {
			const own = await (this.d.localFacts ?? defaultLocalFacts)().catch(
				() => ({
					memoryAvailableBytes: null,
					diskFreeBytes: null,
				}),
			);
			return { ...own, memoryEstimated: false };
		}
		const found = this.d.boxes?.list().find((b) => b.id === id);
		const total = found?.memoryBytes ?? null;
		return {
			memoryAvailableBytes:
				total === null
					? null
					: Math.max(0, Math.round(total - MEMORY_RESERVE_GUESS)),
			memoryEstimated: true,
			diskFreeBytes: found?.diskFreeBytes ?? null,
		};
	}

	/** What a check would do and write, and why it cannot start now. Changes nothing. */
	async prepare(input: HwCheckInput): Promise<HwPlan> {
		const box = this.boxOf(input.box);
		const parts = input.parts;
		const facts = await this.facts(input.box);
		const memoryTestBytes = parts.includes("memory")
			? hwMemoryTestBytes(facts.memoryAvailableBytes ?? 0)
			: 0;
		const diskWriteBytes = parts.includes("disk")
			? hwDiskTestBytes(input.disk, facts.diskFreeBytes ?? 0)
			: 0;
		let refusal: string | null = box.reason;
		let missing: string[] = [];
		const unitParts = parts.filter((p) => p !== "network");
		if (!refusal && this.active.has(input.box))
			refusal = `A hardware check is already running on ${box.name}`;
		const peer = parts.includes("network") ? this.peerOf(input.box) : null;
		if (!refusal && parts.includes("network") && !peer)
			refusal = "The network test needs a second box that is online";
		if (!refusal) refusal = (await this.d.busy?.(input.box)) ?? null;
		if (!refusal && unitParts.length > 0) {
			try {
				const status = await this.targetOf(input.box).status();
				missing = hwMissingFor(parts, status.missing);
				if (status.state === "running") {
					refusal = `A hardware check is already running on ${box.name}`;
					// one that nothing here follows (a start call that failed) is followed again, so it can be cancelled
					await this.adopt(input.box, status).catch(() => null);
				}
			} catch (error) {
				refusal = `${box.name} did not answer: ${messageOf(error)}`;
			}
		}
		return {
			box: input.box,
			boxName: box.name,
			parts,
			disk: input.disk,
			minutes: hwEstimateMinutes({
				parts,
				memoryBytes: memoryTestBytes,
				diskBytes: diskWriteBytes,
			}),
			memoryTestBytes,
			memoryAvailableBytes: facts.memoryAvailableBytes,
			memoryEstimated: facts.memoryEstimated,
			diskWriteBytes,
			diskFreeBytes: facts.diskFreeBytes,
			installPackages: missing,
			runningMachines:
				(await this.d.runningMachines?.(input.box).catch(() => 0)) ?? 0,
			peer,
			refusal,
		};
	}

	// ---- start, follow, finish ----

	async start(
		input: HwStartInput,
		actor: string | null = null,
	): Promise<HwRun> {
		const box = this.boxOf(input.box);
		if (box.reason) throw new NeoError("UNAVAILABLE", box.reason);
		if (this.active.has(input.box))
			throw new NeoError(
				"CONFLICT",
				`A hardware check is already running on ${box.name}`,
			);
		const peer = input.parts.includes("network")
			? this.peerOf(input.box)
			: null;
		if (input.parts.includes("network") && !peer)
			throw new NeoError(
				"INVALID",
				"The network test needs a second box that is online",
			);
		const busy = await this.d.busy?.(input.box);
		if (busy) throw new NeoError("CONFLICT", busy);

		const unitParts = input.parts.filter(
			(p): p is HwUnitPart => p !== "network",
		);
		const target = this.targetOf(input.box);
		let install = false;
		if (unitParts.length > 0) {
			const status = await target.status();
			if (status.state === "running") {
				await this.adopt(input.box, status).catch(() => null);
				throw new NeoError(
					"CONFLICT",
					`A hardware check is already running on ${box.name}`,
				);
			}
			const lacking = hwMissingFor(input.parts, status.missing);
			if (lacking.length > 0 && !input.installPackages)
				throw new NeoError(
					"CONFLICT",
					`These packages are needed and not installed: ${lacking.join(", ")}. Agree to install them first.`,
				);
			install = lacking.length > 0;
		}
		// the same check again, so two starts that arrive together cannot both pass it
		if (this.active.has(input.box))
			throw new NeoError(
				"CONFLICT",
				`A hardware check is already running on ${box.name}`,
			);
		// and nothing is awaited from here to the check's row: other work asks for that row, this asks for the other work
		const since = this.d.busyNow?.(input.box);
		if (since) throw new NeoError("CONFLICT", since);

		const id = (this.d.newId ?? newRunId)();
		const startedAt = this.d.clock();
		this.d.db
			.insert(hwCheck)
			.values({
				id,
				box: input.box,
				boxName: box.name,
				state: "running",
				parts: JSON.stringify(input.parts),
				disk: input.disk,
				actor,
				startedAt,
			})
			.run();
		const active = this.track({
			id,
			box: input.box,
			boxName: box.name,
			parts: input.parts,
			disk: input.disk,
			startedAt,
			peer,
		});
		let lateStart = false;
		try {
			if (unitParts.length > 0)
				await target.start({
					run: id,
					parts: unitParts,
					disk: input.disk,
					install,
				});
		} catch (error) {
			// The call failed, but the box may have started the unit all the same (a timeout, a connection that dropped after the
			// request got there, a helper that was busy with a SMART reading and starts the check later). A check that runs with no
			// row that follows it could not be cancelled and would block the next one: look at the box before giving up.
			const outcome = await this.afterFailedStart(target, id, error);
			if (outcome === "refused") {
				this.active.delete(input.box);
				this.finish(id, "failed", null, messageOf(error), this.d.clock());
				throw error;
			}
			this.d.onError?.("hwcheck.start", error);
			lateStart = outcome === "unsure";
			active.message = lateStart
				? "Waiting for the box to start the check"
				: "Starting";
		}
		active.done = this.drive(
			active,
			target,
			unitParts,
			false,
			lateStart ? (this.d.lateStartMs ?? LATE_START_MS) : this.graceMs,
		);
		return this.view(this.row(id));
	}

	/**
	 * After a start call that threw: `started` (the box runs this very check, follow it), `refused` (the box said no, or nothing can
	 * have started: give up) or `unsure` (an error that says nothing, and the unit is not there yet: it may still come, follow for
	 * longer).
	 */
	private async afterFailedStart(
		target: HwTarget,
		id: string,
		error: unknown,
	): Promise<"started" | "refused" | "unsure"> {
		const status = await target.status().catch(() => null);
		if (status && status.run === id && status.state !== "idle")
			return "started";
		if (
			error instanceof NeoError &&
			["CONFLICT", "INVALID", "NOT_FOUND", "FORBIDDEN"].includes(error.code)
		)
			return "refused";
		return "unsure";
	}

	/**
	 * A check that the box runs and nothing here follows (the start call had failed after the box started it, or a check that was
	 * given up as lost while its box was away): it is found by its run id and followed again, its row running again. Returns the
	 * followed check, `unknown` for a unit that no row of this box knows (it can only be cancelled), or null when nothing runs.
	 */
	private async adopt(
		box: BoxId,
		known?: Awaited<ReturnType<HwTarget["status"]>>,
	): Promise<Active | "unknown" | null> {
		const have = this.active.get(box);
		if (have) return have;
		let target: HwTarget;
		let status: Awaited<ReturnType<HwTarget["status"]>>;
		try {
			target = this.targetOf(box);
			status = known ?? (await target.status());
		} catch {
			return null;
		}
		if (status.state !== "running") return null;
		// the one that was given up as hanging is not followed again (that would hold everything back for good): it can only be cancelled
		if (status.run && this.hung.get(box)?.run === status.run) return "unknown";
		const row = status.run
			? this.d.db.select().from(hwCheck).where(eq(hwCheck.id, status.run)).get()
			: undefined;
		if (!row || row.box !== box) return "unknown";
		const raced = this.active.get(box);
		if (raced) return raced;
		const view = this.view(row);
		const unitParts = view.parts.filter(
			(p): p is HwUnitPart => p !== "network",
		);
		if (unitParts.length === 0) return "unknown";
		if (row.state !== "running")
			this.d.db
				.update(hwCheck)
				.set({
					state: "running",
					verdict: null,
					result: null,
					message: null,
					endedAt: null,
				})
				.where(eq(hwCheck.id, row.id))
				.run();
		const active = this.track({
			id: row.id,
			box,
			boxName: row.boxName,
			parts: view.parts,
			disk: view.disk,
			startedAt: row.startedAt,
			peer: view.parts.includes("network") ? this.peerOf(box) : null,
		});
		active.message = "Found the running check again";
		active.done = this.drive(active, target, unitParts, true);
		return active;
	}

	private track(o: {
		id: string;
		box: BoxId;
		boxName: string;
		parts: HwPart[];
		disk: HwDiskMode;
		startedAt: number;
		peer: { id: BoxId; name: string } | null;
	}): Active {
		const active: Active = {
			...o,
			part: null,
			percent: 0,
			message: "Starting",
			installing: false,
			abort: new AbortController(),
			done: Promise.resolve(),
		};
		this.active.set(o.box, active);
		return active;
	}

	/** Seconds of the whole check that the unit takes (the rest is the network part), for the overall percent. */
	private unitShare(active: Active): number {
		const unit = active.parts.filter((p) => p !== "network");
		if (unit.length === 0) return 0;
		return active.parts.includes("network") ? 0.9 : 1;
	}

	private async drive(
		active: Active,
		target: HwTarget,
		unitParts: HwUnitPart[],
		resumed = false,
		graceMs = this.graceMs,
	): Promise<void> {
		let result: HwResult = {};
		let state: HwRunState = "succeeded";
		let message: string | null = null;
		let hung = false;
		try {
			if (unitParts.length > 0) {
				const outcome = await this.follow(
					active,
					target,
					unitParts,
					resumed,
					graceMs,
				);
				state = outcome.state;
				message = outcome.message;
				result = outcome.result;
				hung = outcome.hung === true;
			}
			if (
				state === "succeeded" &&
				active.parts.includes("network") &&
				active.peer
			) {
				active.part = "network";
				active.message = "Measuring the network";
				active.percent = Math.round(100 * this.unitShare(active));
				const net = await this.measureNet(active);
				if (net) result = { ...result, network: net };
			}
		} catch (error) {
			if (error instanceof Stopped) {
				// the row stays `running`: the next start of neod finds the check again
				this.active.delete(active.box);
				return;
			}
			if (error instanceof HwCancelled) {
				state = "cancelled";
				message = "Cancelled";
			} else {
				state = "failed";
				message = messageOf(error);
				this.d.onError?.("hwcheck", error);
			}
		}
		if (active.abort.signal.aborted && state === "succeeded") {
			state = "cancelled";
			message = "Cancelled";
		}
		// A check that hangs in a program that cannot be stopped is not followed any more: nothing waits for it (backups, updates and
		// the disk scan are released), the owner is told on the attention list until the unit is gone.
		if (hung) this.markHung(active);
		// a cancelled or failed check keeps what it measured of the parts that did finish only when the report said so
		this.finish(
			active.id,
			state,
			state === "succeeded" ? result : (nonEmpty(result) ?? null),
			message,
			this.d.clock(),
		);
		this.active.delete(active.box);
	}

	/** Follows the unit on the box until its report is there; the box may go away for a while (a reboot is not the end). */
	private async follow(
		active: Active,
		target: HwTarget,
		unitParts: HwUnitPart[],
		resumed: boolean,
		graceMs: number,
	): Promise<{
		state: HwRunState;
		message: string | null;
		result: HwResult;
		hung?: boolean;
	}> {
		const share = this.unitShare(active);
		let lastContact = this.d.clock();
		let seenRunning = resumed;
		const startedWait = this.d.clock();
		let cancelAt: number | null = null;
		// The watchdog: what the unit shows (part, percent, message) and since when it shows just that. A check that shows the same
		// for `stuckMs` is asked to stop (`stuckAt`); one that is still there `stopWaitMs` after that hangs in a program that cannot
		// be stopped, and is given up.
		let progressKey = "";
		let progressAt = this.d.clock();
		let stuckAt: number | null = null;
		let stuckRetryAt = 0;
		for (;;) {
			if (this.stopped) throw new Stopped();
			if (active.abort.signal.aborted && cancelAt === null) {
				cancelAt = this.d.clock();
				await target
					.cancel()
					.catch((error) => this.d.onError?.("hwcheck.cancel", error));
			}
			let status: Awaited<ReturnType<HwTarget["status"]>>;
			try {
				status = await target.status();
				lastContact = this.d.clock();
			} catch (error) {
				if (this.d.clock() - lastContact > this.lostMs)
					return {
						state: "interrupted",
						message: `Lost contact with ${active.boxName}: ${messageOf(error)}`,
						result: {},
					};
				await this.sleep(this.pollMs, this.stopCtl.signal);
				continue;
			}
			const mine = status.run === active.id;
			if (status.state === "running" && mine) {
				seenRunning = true;
				active.part = isPart(status.part) ? status.part : active.part;
				active.installing = status.part === "install";
				active.percent = Math.round(share * status.percent);
				if (stuckAt === null) active.message = status.message || active.message;
				// a cancel that came before the unit was up (or that the box did not take) is sent again until the unit ends
				if (
					active.abort.signal.aborted &&
					cancelAt !== null &&
					this.d.clock() - cancelAt >= CANCEL_RETRY_MS
				) {
					cancelAt = this.d.clock();
					await target
						.cancel()
						.catch((error) => this.d.onError?.("hwcheck.cancel", error));
				}
				const key = `${status.part}|${status.percent}|${status.message}`;
				const at = this.d.clock();
				if (key !== progressKey) {
					progressKey = key;
					progressAt = at;
				} else if (stuckAt === null && at - progressAt >= this.stuckMs) {
					stuckAt = at;
					stuckRetryAt = at;
					active.message = `No progress for ${Math.round(this.stuckMs / 60_000)} minutes; stopping the check`;
					this.d.onError?.(
						"hwcheck.stuck",
						new Error(
							`no progress on ${active.boxName} (${status.part ?? "?"}: ${status.message})`,
						),
					);
					await target
						.cancel()
						.catch((error) => this.d.onError?.("hwcheck.cancel", error));
				} else if (stuckAt !== null) {
					// installing packages cannot be cut (the script finishes apt first, apt has time limits of its own): it is waited for
					if (at - stuckAt >= this.stopWaitMs && status.part !== "install")
						return {
							state: "failed",
							message: `The check on ${active.boxName} showed no progress for ${Math.round(this.stuckMs / 60_000)} minutes and does not stop: a program of it hangs, most likely on a drive that does not answer. Restarting the box ends it.`,
							result: {},
							hung: true,
						};
					if (at - stuckRetryAt >= CANCEL_RETRY_MS) {
						stuckRetryAt = at;
						await target
							.cancel()
							.catch((error) => this.d.onError?.("hwcheck.cancel", error));
					}
				}
			} else if (
				mine &&
				(status.state === "done" ||
					status.state === "failed" ||
					status.state === "cancelled")
			) {
				const settled = this.settleUnit(active, status, unitParts);
				// a check that was stopped because nothing moved is a failure with its reason, not a cancel nobody asked for
				if (
					stuckAt !== null &&
					settled.state !== "succeeded" &&
					!active.abort.signal.aborted
				)
					return {
						...settled,
						state: "failed",
						message: `The check on ${active.boxName} showed no progress for ${Math.round(this.stuckMs / 60_000)} minutes and was stopped`,
					};
				return settled;
			} else if (status.state === "running" && status.run !== null && !mine) {
				// another run is up on the box: this one was replaced
				return {
					state: "interrupted",
					message: `The check on ${active.boxName} was replaced by another run`,
					result: {},
				};
			} else if (seenRunning) {
				// it ran, and now the box says idle or shows the end of another run: the unit is gone (the box was restarted)
				return {
					state: "interrupted",
					message: `The check on ${active.boxName} stopped without a report (was the box restarted?)`,
					result: {},
				};
			} else if (this.d.clock() - startedWait > graceMs) {
				return {
					state: "failed",
					message: `The check did not start on ${active.boxName} (is the neod installer up to date there?)`,
					result: {},
				};
			}
			await this.sleep(this.pollMs, this.stopCtl.signal);
		}
	}

	private settleUnit(
		active: Active,
		status: Awaited<ReturnType<HwTarget["status"]>>,
		unitParts: HwUnitPart[],
	): { state: HwRunState; message: string | null; result: HwResult } {
		const report = status.report ?? "";
		const parsed = report ? parseReport(report) : null;
		const result =
			parsed && parsed.run === active.id ? buildResult(report, unitParts) : {};
		if (status.state === "cancelled" || active.abort.signal.aborted)
			return { state: "cancelled", message: "Cancelled", result };
		if (status.state === "failed")
			return {
				state: "failed",
				message: status.message || "The check failed",
				result,
			};
		if (parsed?.run !== active.id)
			return {
				state: "failed",
				message: "The report of the check was not there",
				result: {},
			};
		// "done" only when the report says so and has every part that was asked for: a report that was cut short (too large, a
		// lost line) must not pass for a whole one, and what it still holds is kept
		const absent = unitParts.filter((part) => !result[part]);
		if (parsed.end !== "done" || absent.length > 0)
			return {
				state: "failed",
				message:
					absent.length > 0
						? `The report of the check was incomplete: no result for ${absent.join(", ")}`
						: "The report of the check was incomplete: its end is missing",
				result,
			};
		return { state: "succeeded", message: null, result };
	}

	private async measureNet(active: Active): Promise<HwNetworkResult | null> {
		const peer = active.peer;
		if (!peer || !this.d.boxes) return null;
		const measure = this.d.measure ?? measureNetwork;
		try {
			const m = await measure(
				this.d.boxes.connection(peer.id),
				this.netSeconds,
				AbortSignal.any([active.abort.signal, this.stopCtl.signal]),
			);
			return networkResult({
				peer: peer.name,
				upBytes: m.upBytes,
				upMs: m.upMs,
				downBytes: m.downBytes,
				downMs: m.downMs,
				seconds: this.netSeconds,
			});
		} catch (error) {
			if (this.stopped) throw new Stopped();
			if (error instanceof HwCancelled || active.abort.signal.aborted)
				throw new HwCancelled();
			return {
				verdict: "unknown",
				summary: `The network test did not finish: ${messageOf(error)}`,
				peer: peer.name,
				upMbps: null,
				downMbps: null,
				seconds: this.netSeconds,
				via: "ssh",
				note: "Measured through the ssh connection between the boxes.",
			};
		}
	}

	private finish(
		id: string,
		state: HwRunState,
		result: HwResult | null,
		message: string | null,
		endedAt: number,
	): void {
		const row = this.d.db
			.select()
			.from(hwCheck)
			.where(eq(hwCheck.id, id))
			.get();
		if (row?.state !== "running") return;
		// "good" only with evidence: a part that was asked for and has no result (cancelled, cut short) makes it unknown at best
		let verdict: HwVerdict | null =
			result && nonEmpty(result)
				? hwOverallVerdict(result, this.view(row).parts)
				: null;
		// a check that did not run to its end (cancelled, cut off, lost, hanging) is never "good"; a finding in what it did measure stays
		if (state !== "succeeded" && verdict === "good") verdict = "unknown";
		this.d.db
			.update(hwCheck)
			.set({
				state,
				verdict,
				result: result && nonEmpty(result) ? JSON.stringify(result) : null,
				message,
				endedAt,
			})
			.where(eq(hwCheck.id, id))
			.run();
		this.prune(row.box);
	}

	private prune(box: string): void {
		const old = this.d.db
			.select({ id: hwCheck.id })
			.from(hwCheck)
			.where(eq(hwCheck.box, box))
			.orderBy(desc(hwCheck.startedAt))
			.all()
			.slice(KEEP_PER_BOX);
		for (const { id } of old)
			this.d.db.delete(hwCheck).where(eq(hwCheck.id, id)).run();
	}

	// ---- reading ----

	/** The live progress of the check on a box, or null when none runs. */
	status(box: BoxId): HwProgress | null {
		const a = this.active.get(box);
		if (!a) return null;
		return {
			id: a.id as HwProgress["id"],
			box: a.box,
			state: "running",
			part: a.part,
			percent: Math.min(99, Math.max(0, a.percent)),
			message: a.message.slice(0, 200),
			installing: a.installing,
			cancelling: a.abort.signal.aborted,
			startedAt: a.startedAt,
		};
	}

	/** Whether a check is running on the box (one that is followed here); other work on that box waits for it. */
	isRunning(box: BoxId): boolean {
		return this.active.has(box);
	}

	/**
	 * Asks the check on a box to stop: its test files are removed. It ends as `cancelled`. A check that the box runs and nothing
	 * here follows (its start call failed after the box started it) is found and stopped too. While packages are installed the
	 * script lets apt and dpkg finish first (a cancel in the middle would break the package system), then stops.
	 */
	async cancel(box: BoxId): Promise<void> {
		this.boxOf(box); // a box that is not there (any more) is NOT_FOUND, and nothing is asked of a connection that is not its own
		let a: Active | "unknown" | null | undefined = this.active.get(box);
		if (!a) a = await this.adopt(box);
		if (a === "unknown") {
			await this.targetOf(box).cancel();
			return;
		}
		if (!a)
			throw new NeoError("NOT_FOUND", "No hardware check is running there");
		a.abort.abort();
		a.message = a.installing
			? "Cancelling as soon as the installation is over"
			: "Cancelling";
		// a check that is not followed yet (the unit was just started) is stopped by the follower; waiting is not needed
	}

	history(input: HwHistoryInput = {}): HwRun[] {
		const limit = input.limit ?? 30;
		const q = this.d.db.select().from(hwCheck);
		const rows = (input.box ? q.where(eq(hwCheck.box, input.box)) : q)
			.orderBy(desc(hwCheck.startedAt))
			.limit(limit)
			.all();
		return rows.map((r) => this.view(r));
	}

	get(id: string): HwRun {
		return this.view(this.row(id));
	}

	compare(aId: string, bId: string): HwCompare {
		const a = this.get(aId);
		const b = this.get(bId);
		return { a, b, rows: compareRuns(a, b) };
	}

	/** The drives of a box as SMART says now (the Disk app uses this later). Refused while a check runs there. */
	async smart(box: BoxId): Promise<HwDrive[]> {
		const info = this.boxOf(box);
		if (info.reason) throw new NeoError("UNAVAILABLE", info.reason);
		if (this.active.has(box))
			throw new NeoError(
				"CONFLICT",
				`A hardware check is running on ${info.name}`,
			);
		const read = await this.targetOf(box).smart();
		return parseSmartText(read.text);
	}

	private row(id: string): Row {
		const row = this.d.db
			.select()
			.from(hwCheck)
			.where(eq(hwCheck.id, id))
			.get();
		if (!row) throw new NeoError("NOT_FOUND", "No such check");
		return row;
	}

	private view(row: Row): HwRun {
		let parts: HwPart[] = [];
		try {
			parts = (JSON.parse(row.parts) as unknown[]).filter(isPart);
		} catch {
			parts = [];
		}
		let result: HwResult | null = null;
		if (row.result) {
			try {
				const parsed = HwResultSchema.safeParse(JSON.parse(row.result));
				result = parsed.success ? parsed.data : null;
			} catch {
				result = null;
			}
		}
		return {
			id: row.id as HwRun["id"],
			box: row.box as BoxId,
			boxName: row.boxName,
			state: row.state as HwRunState,
			parts,
			disk: row.disk === "full" ? "full" : "quick",
			startedAt: row.startedAt,
			endedAt: row.endedAt,
			verdict: (row.verdict as HwVerdict | null) ?? null,
			result,
			message: row.message,
		};
	}

	// ---- life ----

	/**
	 * After a start of neod: a check that was running is looked up again. Its unit may still run (neod restarted, the box did not), or
	 * have ended (its report is on the box), or be gone (the box was rebooted: `interrupted`).
	 */
	recover(): void {
		const rows = this.d.db
			.select()
			.from(hwCheck)
			.where(eq(hwCheck.state, "running"))
			.all();
		for (const row of rows) {
			const parts = this.view(row).parts;
			let box: ReturnType<HwcheckService["boxOf"]>;
			try {
				box = this.boxOf(row.box as BoxId);
			} catch {
				this.finish(
					row.id,
					"interrupted",
					null,
					"The box was removed",
					this.d.clock(),
				);
				continue;
			}
			const unitParts = parts.filter((p): p is HwUnitPart => p !== "network");
			if (unitParts.length === 0) {
				this.finish(
					row.id,
					"interrupted",
					null,
					"neod was restarted during the check",
					this.d.clock(),
				);
				continue;
			}
			const active = this.track({
				id: row.id,
				box: row.box as BoxId,
				boxName: box.name,
				parts,
				disk: row.disk === "full" ? "full" : "quick",
				startedAt: row.startedAt,
				peer: parts.includes("network") ? this.peerOf(row.box as BoxId) : null,
			});
			active.message = "Looking up the check again";
			active.done = this.drive(
				active,
				this.targetOf(row.box as BoxId),
				unitParts,
				true,
			);
		}
	}

	/**
	 * What needs the owner: a check that hangs in a program that cannot be stopped (a drive that does not answer). It is not followed
	 * any more, so nothing is held back for it, and it stays on the list until its unit is gone.
	 */
	attention(): AttentionItem[] {
		return [...this.hung.entries()].map(([box, h]) => ({
			id: `hwcheck-stuck:${box}`,
			level: "error" as const,
			title: `A hardware check on ${h.boxName} hangs`,
			detail:
				`It showed no progress for ${h.minutes} minutes and does not stop: a program of the check is stuck, most likely on a drive that does not answer. Restarting ${h.boxName} ends it. Backups and updates are not held back by it any more.`.slice(
					0,
					500,
				),
			href: null,
		}));
	}

	private markHung(active: Active): void {
		const old = this.hung.get(active.box);
		if (old) clearInterval(old.timer);
		const timer = setInterval(() => {
			void this.recheckHung(active.box);
		}, HUNG_RECHECK_MS);
		timer.unref();
		this.hung.set(active.box, {
			run: active.id,
			boxName: active.boxName,
			minutes: Math.round(this.stuckMs / 60_000),
			timer,
		});
	}

	/** Looks at a check that was given up as hanging: when its unit is gone, the notice goes. */
	async recheckHung(box: BoxId): Promise<void> {
		const h = this.hung.get(box);
		if (!h) return;
		try {
			const status = await this.targetOf(box).status();
			if (status.state === "running" && status.run === h.run) return;
		} catch {
			return; // the box does not answer: the notice stays
		}
		clearInterval(h.timer);
		this.hung.delete(box);
	}

	/** Stops following (the checks themselves go on in their units). */
	async stop(): Promise<void> {
		this.stopped = true;
		this.stopCtl.abort();
		for (const h of this.hung.values()) clearInterval(h.timer);
		await Promise.allSettled([...this.active.values()].map((a) => a.done));
	}

	/** Waits for the check on a box to end (tests). */
	async ended(box: BoxId): Promise<void> {
		await this.active.get(box)?.done;
	}

	get isStopped(): boolean {
		return this.stopped;
	}

	/** The number of checks that ran, for a quick look at the table. */
	count(): number {
		return (
			this.d.db.select({ n: sql<number>`count(*)` }).from(hwCheck).get()?.n ?? 0
		);
	}
}

// ---- helpers ----

const newRunId = (): string => randomBytes(8).toString("hex");

const messageOf = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error)).slice(0, 300);

const isPart = (v: unknown): v is HwPart =>
	v === "memory" || v === "disk" || v === "cpu" || v === "network";

const nonEmpty = (r: HwResult): HwResult | null =>
	r.memory || r.disk || r.cpu || r.network ? r : null;

async function defaultLocalFacts(): Promise<{
	memoryAvailableBytes: number | null;
	diskFreeBytes: number | null;
}> {
	let memoryAvailableBytes: number | null = null;
	try {
		const text = await readFile("/proc/meminfo", "utf8");
		const m = /^MemAvailable:\s+(\d+) kB/m.exec(text);
		if (m) memoryAvailableBytes = Number(m[1]) * 1024;
	} catch {
		// not Linux
	}
	let diskFreeBytes: number | null = null;
	try {
		const s = await statfs("/var/lib");
		diskFreeBytes = Number(s.bavail) * Number(s.bsize);
	} catch {
		// no such folder
	}
	return { memoryAvailableBytes, diskFreeBytes };
}
