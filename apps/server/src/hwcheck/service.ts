import { randomBytes } from "node:crypto";
import { readFile, statfs } from "node:fs/promises";
import {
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
	/** Machines running on a box; the check slows them down and the owner is told. */
	runningMachines?: (box: BoxId) => Promise<number>;
	pollMs?: number;
	/** How long a box may stay out of reach while it is followed before the check is given up (default 3 minutes). */
	lostMs?: number;
	/** How long the unit may take to show up after it was started (default 30 s). */
	startGraceMs?: number;
	netSeconds?: number;
	newId?: () => string;
	measure?: (
		conn: NetConn,
		seconds: number,
		signal: AbortSignal,
	) => Promise<NetMeasure>;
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
	state: HwRunState;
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

	constructor(private readonly d: HwcheckServiceDeps) {
		this.pollMs = d.pollMs ?? 2000;
		this.lostMs = d.lostMs ?? 180_000;
		this.graceMs = d.startGraceMs ?? 30_000;
		this.netSeconds = d.netSeconds ?? HW_NET_SECONDS;
		this.sleep = d.sleep ?? sleepDefault;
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
				if (status.state === "running")
					refusal = `A hardware check is already running on ${box.name}`;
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
			if (status.state === "running")
				throw new NeoError(
					"CONFLICT",
					`A hardware check is already running on ${box.name}`,
				);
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
		try {
			if (unitParts.length > 0)
				await target.start({
					run: id,
					parts: unitParts,
					disk: input.disk,
					install,
				});
		} catch (error) {
			this.active.delete(input.box);
			this.finish(id, "failed", null, messageOf(error), this.d.clock());
			throw error;
		}
		active.done = this.drive(active, target, unitParts, install);
		return this.view(this.row(id));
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
			state: "running",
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
		install: boolean,
		resumed = false,
	): Promise<void> {
		let result: HwResult = {};
		let state: HwRunState = "succeeded";
		let message: string | null = null;
		try {
			if (unitParts.length > 0) {
				const outcome = await this.follow(
					active,
					target,
					unitParts,
					install,
					resumed,
				);
				state = outcome.state;
				message = outcome.message;
				result = outcome.result;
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
		install: boolean,
		resumed: boolean,
	): Promise<{ state: HwRunState; message: string | null; result: HwResult }> {
		const share = this.unitShare(active);
		let lastContact = this.d.clock();
		let seenRunning = resumed;
		const startedWait = this.d.clock();
		let cancelSent = false;
		for (;;) {
			if (this.stopped) throw new Stopped();
			if (active.abort.signal.aborted && !cancelSent) {
				cancelSent = true;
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
				active.message = status.message || active.message;
			} else if (
				mine &&
				(status.state === "done" ||
					status.state === "failed" ||
					status.state === "cancelled")
			) {
				return this.settleUnit(active, status, unitParts, install);
			} else if (seenRunning || (status.run !== null && !mine)) {
				// it ran, and now the box says idle or shows another run: the unit is gone (the box was restarted) or was replaced
				return {
					state: "interrupted",
					message:
						status.state === "idle"
							? `The check on ${active.boxName} stopped without a report (was the box restarted?)`
							: `The check on ${active.boxName} was replaced by another run`,
					result: {},
				};
			} else if (this.d.clock() - startedWait > this.graceMs) {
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
		_install: boolean,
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
		const verdict: HwVerdict | null =
			result && nonEmpty(result) ? hwOverallVerdict(result) : null;
		const row = this.d.db
			.select()
			.from(hwCheck)
			.where(eq(hwCheck.id, id))
			.get();
		if (row?.state !== "running") return;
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
			state: a.state,
			part: a.part,
			percent: Math.min(99, Math.max(0, a.percent)),
			message: a.message.slice(0, 200),
			installing: a.installing,
			startedAt: a.startedAt,
		};
	}

	/** Asks the check on a box to stop: its test files are removed. It ends as `cancelled`. */
	async cancel(box: BoxId): Promise<void> {
		const a = this.active.get(box);
		if (!a)
			throw new NeoError("NOT_FOUND", "No hardware check is running there");
		a.abort.abort();
		a.message = "Cancelling";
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
			parts = (JSON.parse(row.parts) as unknown[]).filter(isPartAny);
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
				false,
				true,
			);
		}
	}

	/** Stops following (the checks themselves go on in their units). */
	async stop(): Promise<void> {
		this.stopped = true;
		this.stopCtl.abort();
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
const isPartAny = isPart;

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
