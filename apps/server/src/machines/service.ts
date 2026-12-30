import { EventEmitter } from "node:events";
import {
	type HelperClient,
	isCompositeVm,
	type VmDriver,
	type VmEvent,
	vmOn,
} from "@neo/host";
import {
	type BoxId,
	type Color,
	type HardwarePatch,
	type HardwareResult,
	type HostCapacity,
	Machine,
	type MachineDetail,
	type MachineOp,
	type MachineState,
	type MachinesEvent,
	NeoError,
	type PowerAction,
	type Snapshot,
	slotOfPool,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { LookStore } from "../look/store.js";
import { computeCapacity, DEFAULT_RESERVE_PERCENT } from "./capacity.js";
import type { MachineEventLog } from "./event-log.js";
import { FreedMemoryNotes } from "./freed-memory-notes.js";
import type { DiskGuard } from "./guard.js";
import { OriginalStore } from "./originals.js";
import { type MachinePlaces, SYSTEM_PLACE } from "./places.js";
import { OpQueue } from "./queue.js";
import { AddressTracker, type MachineRuntime } from "./runtime.js";
import { SnapshotSizes } from "./snapshot-sizes.js";
import type { VmMetricsService } from "./vm-metrics.js";

/** A domain event re-reads the machine after this pause; events of one burst share the read. */
const DEBOUNCE_MS = 100;
/** How long a requested shutdown keeps the machine busy before it is given up on. */
const SHUTDOWN_WAIT_MS = 120_000;

type Busy = NonNullable<Machine["busy"]>;

export interface MachineServiceOptions {
	driver: VmDriver;
	/** The task that records machine events (2a.14) writes into it; the service itself keeps nothing here yet. */
	db: Db;
	clock: () => number;
	guard: DiskGuard;
	pollMs?: number;
	/** A failed background read or a log line worth keeping. */
	onError?: (error: unknown) => void;
	/** Machine log lines (`did not shut down within 2 minutes`), besides the event log. */
	onLog?: (name: string, level: "info" | "warn", message: string) => void;
	/** The Logs tab: lifecycle lines, neo's own actions, the guest agent (2a.14). */
	log?: MachineEventLog;
	/** When each machine started. */
	runtime?: MachineRuntime;
	/** CPU and memory of running machines. */
	vmMetrics?: VmMetricsService;
	/** Disk > VM reserve in percent, read at every `capacity()` (default 10). */
	reservePercent?: () => number;
	/** A reason a machine may not start right now (a hardware check holds most of the memory and disk), or null. */
	startBlocked?: () => string | null;
	/** Why nothing is started on a computer now: it is about to be restarted or switched off. */
	goingDown?: (box: BoxId) => string | null;
	/** neo-helper, for the RAM size of internal snapshots (2c.2). Without it those sizes are unknown. */
	helper?: HelperClient;
	/** How long a snapshot list waits for sizes (default 2 s). */
	sizeTimeoutMs?: number;
	/** The places of this server a disk can lie in; without it there is the system disk only. */
	places?: MachinePlaces;
}

/** How a neo action reads in the Logs tab. */
const OP_LABEL: Record<MachineOp, string> = {
	start: "Start requested",
	shutdown: "Shutdown requested",
	reboot: "Restart requested",
	forceOff: "Forced off",
	pause: "Paused",
	resume: "Resumed",
	create: "Machine created",
	delete: "Machine deleted",
	hardware: "Hardware changed",
	disk: "Disk changed",
	cdrom: "CD drive changed",
	snapshot: "Snapshot changed",
	revert: "Snapshot restored",
	export: "Disk exported",
	rename: "Machine renamed",
	backup: "Backup made",
	restore: "Restored from a backup",
	move: "Moved to another box",
};

/** The line (and its level) a lifecycle event adds to the Logs tab; null when it adds none. */
export function lifecycleLine(
	detail: string,
): { level: "info" | "warn" | "error"; message: string } | null {
	if (/^Started\b/.test(detail))
		return { level: "info", message: "Machine started" };
	if (/^(Stopped Crashed|Crashed)\b/.test(detail))
		return { level: "error", message: "Machine crashed" };
	if (/^(Stopped|Shutdown)\b/.test(detail))
		return { level: "info", message: "Machine stopped" };
	// A pause for lack of disk space is reported with its reason once the machine is read.
	if (/^Suspended\b/.test(detail) && !/I\/O/i.test(detail))
		return { level: "info", message: "Machine paused" };
	if (/^Resumed\b/.test(detail))
		return { level: "info", message: "Machine resumed" };
	return null;
}

/** The places of a server without data disks. */
const SYSTEM_ONLY: MachineService["places"] = {
	nameOf: () => SYSTEM_PLACE,
	list: async () => [],
	leaveOff: () => {},
	async ready(place) {
		if (place === "system") return "neo-vms";
		throw new NeoError("NOT_FOUND", "There is no disk there");
	},
	async readyFor(disks) {
		if (disks.some((d) => slotOfPool(d.pool)))
			throw new NeoError("UNAVAILABLE", "The data disks are not looked at yet");
	},
};

/** What reads or replaces a machine's disk files as a whole. */
const COPIES_DISKS: ReadonlySet<MachineOp> = new Set([
	"export",
	"move",
	"restore",
]);

/**
 * `hold` refuses because the machine sits on the layer of a backup. A class of its own: nothing else is working on the
 * machine then, and a caller that words a busy machine for itself has to pass this reason on.
 */
export class OnBackupLayer extends NeoError {
	constructor(name: string, box?: string) {
		super(
			"CONFLICT",
			`${name}${box ? ` on ${box}` : ""} still runs on the working layer of a backup; neod merges it first. Try again in a few minutes`,
		);
	}
}

/**
 * The server's view of the machines: a cache kept in step with the driver (events, resync, poll), the per-machine
 * operation queue, and the change feed behind `machines.watch`. A mutation of a machine goes through `run`, which
 * serialises it, shows the machine as busy and re-reads it afterwards (L7: some operations raise no event).
 */
export class MachineService {
	readonly driver: VmDriver;
	readonly guard: DiskGuard;
	private readonly placesKnown?: MachinePlaces;
	/** The originals of machines that were moved to another box: their volumes and names are kept (see `originals.ts`). */
	readonly originals: OriginalStore;
	/** Why neod left a machine's definition as it is (memory its guest frees): part of its detail. */
	readonly freedMemory: FreedMemoryNotes;
	/** The colours the owner gave machines: every view carries its own (`color`, null: like its box). */
	private readonly look: LookStore;
	private readonly reservePercent?: () => number;
	private readonly startBlocked?: () => string | null;
	private readonly goingDown?: (box: BoxId) => string | null;
	private readonly snapshotSizes: SnapshotSizes;
	readonly events = new EventEmitter<{ change: [MachinesEvent] }>();

	private readonly clock: () => number;
	private readonly pollMs: number;
	private readonly onError?: (error: unknown) => void;
	private readonly onLog?: MachineServiceOptions["onLog"];
	private readonly log?: MachineEventLog;
	private readonly runtime?: MachineRuntime;
	private readonly vmMetrics?: VmMetricsService;
	private readonly addresses: AddressTracker;
	private readonly liveSeen = new Map<string, string>();
	private readonly lastStopLine = new Map<string, number>();
	private unsubscribeMetrics: (() => void) | null = null;
	private readonly queue: OpQueue;
	private readonly cache = new Map<string, Machine>();
	private readonly holds = new Map<string, Busy>();
	/** The end of the work `aside` is at, by machine. */
	private readonly asides = new Map<string, Promise<void>>();
	private readonly waits = new Map<
		string,
		{ busy: Busy; timer: ReturnType<typeof setTimeout> }
	>();
	private readonly reserved = new Map<
		string,
		{ count: number; since: number }
	>();
	private readonly dirty = new Set<string>();
	private readonly pending = new Set<string>();
	private readonly reading = new Map<string, Promise<void>>();
	private debounce: ReturnType<typeof setTimeout> | null = null;
	private poller: ReturnType<typeof setInterval> | null = null;
	private unwatch: (() => void) | null = null;
	private stopped = true;
	private hasLoaded = false;

	/**
	 * True once the list was read from the driver at least once. Until then `list()` is empty because libvirt was not
	 * reachable, not because there are no machines: whoever acts on an absence (a cleanup) must wait for this.
	 */
	get loaded(): boolean {
		return this.hasLoaded;
	}

	/**
	 * Refuses `what` while a first set-up is still in the drive of a machine (`first-start.ts`, which sets it). Whoever keeps or copies a
	 * machine asks, before the operation is queued: it may take the CD out itself, which is an operation too.
	 */
	assertSettled: (name: string, what: string) => Promise<void> = async () => {};

	constructor(opts: MachineServiceOptions) {
		// One listener per open `machines.watch` (tabs, a phone): more than ten is normal.
		this.events.setMaxListeners(0);
		this.driver = opts.driver;
		this.guard = opts.guard;
		this.placesKnown = opts.places;
		this.originals = new OriginalStore(opts.db, opts.clock);
		this.freedMemory = new FreedMemoryNotes(opts.db, opts.clock);
		this.look = new LookStore(opts.db, opts.clock);
		this.reservePercent = opts.reservePercent;
		this.startBlocked = opts.startBlocked;
		this.goingDown = opts.goingDown;
		this.snapshotSizes = new SnapshotSizes({
			driver: opts.driver,
			helper: opts.helper,
			clock: opts.clock,
			timeoutMs: opts.sizeTimeoutMs,
		});
		this.clock = opts.clock;
		this.pollMs = opts.pollMs ?? 30_000;
		this.onError = opts.onError;
		this.onLog = opts.onLog;
		this.log = opts.log;
		this.runtime = opts.runtime;
		this.vmMetrics = opts.vmMetrics;
		this.addresses = new AddressTracker({
			driver: opts.driver,
			onChange: (name) => this.touchLive(name),
			onAgent: (name) =>
				this.record(name, "info", "agent", "Guest agent connected"),
			onError: (error) => this.onError?.(error),
		});
		this.queue = new OpQueue({
			clock: opts.clock,
			onChange: (name) => this.publish(name),
			onSlow: (name, op) =>
				this.record(
					name,
					"warn",
					"neo",
					`${op} has been running for over 10 minutes`,
				),
		});
	}

	async start(): Promise<void> {
		this.stopped = false;
		try {
			await this.reload(false);
		} catch (error) {
			// libvirt not reachable yet: the poll tries again.
			this.onError?.(error);
		}
		this.reconcileRuntime();
		this.refreshAddresses();
		this.unsubscribeMetrics =
			this.vmMetrics?.onSample((uuids) => this.liveChanged(uuids)) ?? null;
		this.unwatch = this.driver.watch((event) => this.onDriverEvent(event));
		this.poller = setInterval(() => {
			this.reload(true)
				.then(() => this.refreshAddresses())
				.catch((error) => this.onError?.(error));
		}, this.pollMs);
		this.poller.unref?.();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.unwatch?.();
		this.unwatch = null;
		this.unsubscribeMetrics?.();
		this.unsubscribeMetrics = null;
		this.addresses.stop();
		if (this.poller) clearInterval(this.poller);
		this.poller = null;
		if (this.debounce) clearTimeout(this.debounce);
		this.debounce = null;
		this.pending.clear();
		for (const wait of this.waits.values()) clearTimeout(wait.timer);
		this.waits.clear();
	}

	/** The cached machines, busy merged in, ordered by name. */
	list(): Machine[] {
		const colors = this.look.machineColors();
		return [...this.cache.values()]
			.map((m) => this.view(m, colors))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	/**
	 * One machine as the cache has it. A machine the cache holds as not running is read from the driver first: the
	 * cache follows libvirt through events, a debounce and a poll, so it can lag a start by a moment while the
	 * detail page (read straight from the driver) already says Running. The console must not turn that owner away.
	 */
	async listed(name: string): Promise<Machine | undefined> {
		const cached = this.list().find((m) => m.name === name);
		if (cached?.state === "running") return cached;
		await this.readOne(name).catch((error) => this.onError?.(error));
		return this.list().find((m) => m.name === name);
	}

	async get(name: string): Promise<MachineDetail> {
		const detail = await this.driver.get(name);
		if (!detail)
			throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
		return {
			...detail,
			busy: this.busyOf(name),
			...this.overlay(detail),
			...this.freedMemoryOf(detail),
			color: this.look.machineColors().get(detail.id) ?? null,
		};
	}

	/** What becomes of memory the guest frees, with the reason where neod leaves the definition as it is. */
	private freedMemoryOf({
		id,
		freedMemory,
	}: MachineDetail): Pick<MachineDetail, "freedMemory"> {
		if (!freedMemory) return {};
		// the reason is this server's to give, whatever a box may have sent
		const { why: _why, ...said } = freedMemory;
		const why = said.next ? null : this.freedMemory.get(id);
		return { freedMemory: { ...said, ...(why ? { why } : {}) } };
	}

	/** Gives the machine with this UUID a colour of its own, or none (`null`). Returns it as it is listed. */
	setColor(id: string, color: Color | null): Machine {
		const found = [...this.cache.values()].find((m) => m.id === id);
		if (!found) throw new NeoError("NOT_FOUND", "There is no such machine");
		this.look.setMachineColor(id, color);
		this.emitUpsert(found);
		return this.view(found);
	}

	/**
	 * The colour of a machine the owner deleted goes with it. Not while a move keeps an original of it: the machine can come back
	 * with that one, under the same UUID.
	 */
	forgetColor(id: string): void {
		if (!this.originals.get(id)) this.look.setMachineColor(id, null);
	}

	/** The snapshots of a machine with their sizes (null where unknown or not ready within 2 s). */
	async snapshots(name: string): Promise<Snapshot[]> {
		const box = this.boxOf(name);
		return this.snapshotSizes.fill(
			name,
			await this.driver.snapshots(name),
			box,
		);
	}

	/** Re-reads one machine, or all of them. */
	async refresh(name?: string): Promise<void> {
		if (name === undefined) {
			await this.reload(true);
			return;
		}
		await this.readOne(name);
	}

	get places(): Pick<
		MachinePlaces,
		"ready" | "readyFor" | "list" | "nameOf" | "leaveOff"
	> {
		return this.placesKnown ?? SYSTEM_ONLY;
	}

	/** Runs a mutation of one machine: one at a time per machine, the same `opId` once, the machine re-read after. */
	run<T>(
		name: string,
		op: MachineOp,
		opId: string,
		fn: () => Promise<T>,
		opts: { quiet?: boolean; byRestart?: boolean } = {},
	): Promise<T> {
		// going back to a snapshot may start the machine too
		const down =
			(op === "start" || op === "revert") && !opts.byRestart
				? this.goingDown?.(this.boxOf(name))
				: null;
		if (down) return Promise.reject(new NeoError("CONFLICT", down));
		const held = this.holds.get(name);
		// A machine that is being created is not the owner's to start or change yet (the job would undo it under them).
		if (op !== "create" && this.reserved.has(name)) {
			return Promise.reject(
				new NeoError("CONFLICT", `${name} is being created`),
			);
		}
		if (held) {
			return Promise.reject(
				new NeoError("CONFLICT", `${name} is busy: ${held.op}`),
			);
		}
		return this.queue.run(name, opId, op, async () => {
			try {
				const result = await fn();
				this.record(name, "info", "neo", OP_LABEL[op]);
				return result;
			} catch (error) {
				const why = error instanceof Error ? error.message : "failed";
				if (!opts.quiet)
					this.record(name, "warn", "neo", `${OP_LABEL[op]} failed: ${why}`);
				throw error;
			} finally {
				// No event follows some operations (snapshots, resize), so the machine is read again.
				await this.readOne(name).catch((error) => this.onError?.(error));
			}
		});
	}

	/**
	 * Runs a moment of neod's own work on a machine, beside what the owner does: the machine is not shown as busy, and a start or a job that
	 * comes meanwhile is not refused, it goes on right after. CONFLICT when something has the machine already.
	 */
	async aside<T>(name: string, fn: () => Promise<T>): Promise<T> {
		this.assertNotBusy(name);
		const work = this.queue.aside(name, fn);
		if (!work) throw new NeoError("CONFLICT", `${name} is busy`);
		const over = work.then(
			() => undefined,
			() => undefined,
		);
		this.asides.set(name, over);
		void over.then(() => {
			if (this.asides.get(name) === over) this.asides.delete(name);
		});
		return await work;
	}

	/**
	 * Marks a machine busy for a job (export, clone source) until the returned function is called. `box`: the computer the
	 * machine is on, when the caller knows it; without it every computer that has a machine of this name is asked.
	 */
	async hold(name: string, op: MachineOp, box?: BoxId): Promise<() => void> {
		this.assertNotBusy(name);
		const entry: Busy = { op, since: this.clock() };
		this.holds.set(name, entry);
		this.publish(name);
		const aside = this.asides.get(name);
		if (aside) await aside;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			if (this.holds.get(name) === entry) this.holds.delete(name);
			this.publish(name);
		};
		if (COPIES_DISKS.has(op)) {
			// A disk on the working layer of a backup holds only what was written since: a copy of that one file, or new disks in
			// its place, would lose the rest. Taken first and looked at second, so that nothing slips in between.
			// The computer itself is asked: by the name alone one would answer for both where two define it. A box that does
			// not answer cannot be worked on either.
			const driver = this.driver;
			const boxes: BoxId[] = box ? [box] : ["local"];
			if (!box && isCompositeVm(driver))
				boxes.push(
					...driver
						.boxes()
						.filter((other) =>
							driver.known(other).some((m) => m.name === name),
						),
				);
			for (const on of boxes) {
				const detail = await vmOn(driver, on)
					.get(name)
					.catch(() => null);
				if (detail?.disks.some((d) => d.volume?.includes(".neo-bk-"))) {
					release();
					// this server is named only where another box has a machine of that name too, which could be read into it
					const twin =
						isCompositeVm(driver) &&
						driver
							.boxes()
							.some((o) => driver.known(o).some((m) => m.name === name));
					throw new OnBackupLayer(
						name,
						on !== "local" && isCompositeVm(driver)
							? (driver.nameOf(on) ?? "another box")
							: twin
								? "this server"
								: undefined,
					);
				}
			}
		}
		return release;
	}

	/** Refuses while something else works on the machine, without taking it. */
	assertNotBusy(name: string): void {
		const busy = this.busyOf(name);
		if (busy) throw new NeoError("CONFLICT", `${name} is busy: ${busy.op}`);
	}

	/** Names of machines being created: taken, though no domain exists yet. */
	reserveName(name: string): () => void {
		const entry = this.reserved.get(name);
		this.reserved.set(name, {
			count: (entry?.count ?? 0) + 1,
			since: entry?.since ?? this.clock(),
		});
		this.publish(name);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const current = this.reserved.get(name);
			const left = (current?.count ?? 1) - 1;
			if (left <= 0) this.reserved.delete(name);
			else if (current) this.reserved.set(name, { ...current, count: left });
			this.publish(name);
		};
	}

	/** A name that is being created, or that a kept original of a moved machine holds (it stays reserved until the original is deleted). */
	isReserved(name: string): boolean {
		return this.reserved.has(name) || this.originals.nameReserved(name);
	}

	/** `quiet`: a failure is the caller's to log. `byRestart`: the restart of the computer puts on again what it stopped. */
	async power(
		name: string,
		action: PowerAction,
		opId: string,
		opts: { quiet?: boolean; byRestart?: boolean } = {},
	): Promise<void> {
		if (action === "start") {
			const blocked = this.startBlocked?.();
			if (blocked) throw new NeoError("CONFLICT", blocked);
		}
		const act = async () => {
			const current = await this.driver.get(name);
			if (!current)
				throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
			const refusal = powerRefusal(name, current.state, action);
			if (refusal) throw new NeoError("CONFLICT", refusal);
			if (action === "start") {
				await this.assertMoveOver(current, "start");
				await this.places.readyFor(current.disks);
			}
			await this.driver.power(name, action);
			if (action === "shutdown") this.waitForShutdown(name);
		};
		await this.run(name, action, opId, act, opts);
	}

	/** Changes the hardware of a machine; autostart is not switched on for a copy whose move is not over (libvirt would start it). */
	async updateHardware(
		name: string,
		patch: HardwarePatch,
		opId: string,
	): Promise<HardwareResult> {
		return await this.run(name, "hardware", opId, async () => {
			if (patch.autostart === true) {
				const current = await this.driver.get(name);
				if (current) await this.assertMoveOver(current, "autostart");
			}
			return await this.driver.updateHardware(name, patch);
		});
	}

	/**
	 * CONFLICT for the copy of a machine whose move is not over: its UEFI and TPM state may be half written, and a guest that boots on it
	 * writes state of its own that no step of the move can finish or take back. The machine on the box it comes from is no copy and may
	 * start; when that box cannot say so, nothing is started on a guess. `deleting` is a move that is over (the copy is the machine, its
	 * original is being removed). The move's own job and recovery use the driver and do not come through here.
	 */
	async assertMoveOver(
		machine: Pick<MachineDetail, "id" | "name">,
		what: "start" | "autostart" | "revert",
	): Promise<void> {
		const row = this.originals.get(machine.id);
		if (!row || row.state === "kept" || row.state === "deleting") return;
		const original = await (async () =>
			vmOn(this.driver, row.fromBox).get(machine.name))().catch(() => null);
		if (original?.id === row.uuid) return;
		throw new NeoError(
			"CONFLICT",
			`The move of ${machine.name} to another box is not finished, so neod does not ${what === "start" ? "start it" : what === "revert" ? "roll it back" : "switch its autostart on"} yet. neod finishes the move by itself once both boxes answer; Home says what can be done meanwhile`,
		);
	}

	/** The box a machine lives on, as the list has it (box 1 for a name it does not know). */
	boxOf(name: string): BoxId {
		return this.cache.get(name)?.box ?? "local";
	}

	/** What a box has and what its machines are promised (box 1 when none is named). */
	async capacity(box: BoxId = "local"): Promise<HostCapacity> {
		const driver = vmOn(this.driver, box);
		const [caps, pools] = await Promise.all([
			driver.capabilities(),
			driver.pools(),
		]);
		return computeCapacity(
			caps,
			this.list().filter((m) => m.box === box),
			pools,
			this.reservePercent?.() ?? DEFAULT_RESERVE_PERCENT,
		);
	}

	/** A machine an operation is under way on (running, held, being created or waited for), if there is one; with `box`, one of that computer. */
	busyWith(box?: BoxId): string | null {
		const there = (name: string) =>
			box === undefined || this.boxOf(name) === box;
		for (const names of [this.holds, this.waits, this.reserved])
			for (const name of names.keys()) if (there(name)) return name;
		return this.queue.active(there);
	}

	// ---- internals ----

	private busyOf(name: string): Busy | null {
		return (
			this.queue.busy(name) ??
			this.holds.get(name) ??
			this.waits.get(name)?.busy ??
			this.creating(name) ??
			null
		);
	}

	private creating(name: string): Busy | null {
		const entry = this.reserved.get(name);
		return entry ? { op: "create", since: entry.since } : null;
	}

	private view(machine: Machine, colors = this.look.machineColors()): Machine {
		return {
			...machine,
			busy: this.busyOf(machine.name),
			...this.overlay(machine),
			// ours, whatever the driver (or a box) may have sent
			color: colors.get(machine.id) ?? null,
		};
	}

	/**
	 * What the driver cannot know about a machine: its address (L11), CPU and memory use (L12) and when it started.
	 * Only known values replace the driver's; a stopped machine has none.
	 */
	private overlay(machine: Machine): Partial<Machine> {
		if (machine.state === "stopped")
			return {
				ip: null,
				ipSource: null,
				cpuPercent: null,
				memoryUsedMiB: null,
				startedAt: null,
				// What neo saw wins; else what the driver knows (the mock seeds one).
				stoppedAt: this.runtime?.stoppedAt(machine.id) ?? machine.stoppedAt,
			};
		const out: Partial<Machine> = { stoppedAt: null };
		const address = this.addresses.get(machine.name);
		if (address) {
			out.ip = address.ip;
			out.ipSource = address.source;
		}
		const point = this.vmMetrics?.latest(machine.id);
		if (point?.cpuPercent != null)
			out.cpuPercent = Math.round(point.cpuPercent * 10) / 10;
		if (point?.memoryUsedMiB != null)
			out.memoryUsedMiB = Math.round(point.memoryUsedMiB);
		const started = this.runtime?.startedAt(machine.id);
		if (started) out.startedAt = started;
		return out;
	}

	/** Tells the subscribers when the live numbers of a machine changed since they were last sent. */
	private touchLive(name: string): void {
		const machine = this.cache.get(name);
		if (!machine) return;
		if (this.liveSeen.get(name) === JSON.stringify(this.view(machine))) return;
		this.emitUpsert(machine);
	}

	/** Sends a machine to the subscribers and remembers exactly what was sent. */
	private emitUpsert(machine: Machine): void {
		const view = this.view(machine);
		this.liveSeen.set(machine.name, JSON.stringify(view));
		this.emit({ kind: "upsert", machine: view });
	}

	/** New metric points: the machines they belong to are sent again if a number changed. */
	private liveChanged(uuids: string[]): void {
		const wanted = new Set(uuids);
		for (const machine of this.cache.values())
			if (wanted.has(machine.id)) this.touchLive(machine.name);
	}

	private refreshAddresses(): void {
		// a box that is away or being updated refuses the question: its machines keep the address they had
		const running = [...this.cache.values()]
			.filter((m) => m.state === "running" && !m.offline)
			.map((m) => m.name);
		this.addresses.refresh(running).catch((error) => this.onError?.(error));
	}

	/** A machine that is not running has no start time; one that runs keeps what was recorded. */
	private reconcileRuntime(): void {
		if (!this.runtime) return;
		for (const machine of this.cache.values())
			if (machine.state === "stopped") {
				this.runtime.reconcileStopped(machine.id, this.clock());
				this.touchLive(machine.name);
			}
	}

	/** A line for the Logs tab of a machine (by name), and for the `onLog` hook. */
	record(
		name: string,
		level: "info" | "warn" | "error",
		source: "neo" | "libvirt" | "agent",
		message: string,
	): void {
		if (level === "warn") this.onLog?.(name, "warn", message);
		const machine = this.cache.get(name);
		if (!machine || !this.log) return;
		try {
			this.log.add(machine.id, level, source, message);
		} catch (error) {
			this.onError?.(error);
		}
	}

	private emit(event: MachinesEvent): void {
		this.events.emit("change", event);
	}

	/** Tells the subscribers that the busy state of a machine changed. */
	private publish(name: string): void {
		const machine = this.cache.get(name);
		if (machine) this.emitUpsert(machine);
	}

	/** Keeps a machine busy as `shutdown` until it stops, or gives up after two minutes. */
	private waitForShutdown(name: string): void {
		const existing = this.waits.get(name);
		if (existing) clearTimeout(existing.timer);
		const busy: Busy = { op: "shutdown", since: this.clock() };
		const timer = setTimeout(() => {
			if (this.waits.get(name)?.busy !== busy) return;
			this.waits.delete(name);
			this.record(name, "warn", "neo", "did not shut down within 2 minutes");
			this.publish(name);
		}, SHUTDOWN_WAIT_MS);
		timer.unref?.();
		this.waits.set(name, { busy, timer });
	}

	private endShutdownWait(name: string, state: MachineState | null): void {
		const wait = this.waits.get(name);
		if (!wait) return;
		// Still running: the shutdown has not happened yet.
		if (state === "running") return;
		clearTimeout(wait.timer);
		this.waits.delete(name);
	}

	private onDriverEvent(event: VmEvent): void {
		if (this.stopped) return;
		if (event.type === "resync") {
			this.reload(false).catch((error) => this.onError?.(error));
			return;
		}
		if (event.type === "notice") {
			// For the Logs tab and the `onLog` hook; the machine itself did not change.
			this.record(event.name, "warn", "neo", event.message);
			return;
		}
		this.onLifecycle(event);
		this.pending.add(event.name);
		if (this.debounce) return;
		this.debounce = setTimeout(() => {
			this.debounce = null;
			const names = [...this.pending];
			this.pending.clear();
			for (const name of names)
				this.readOne(name).catch((error) => this.onError?.(error));
		}, DEBOUNCE_MS);
	}

	/** The Logs tab, the start time and the address lookup follow the lifecycle events. */
	private onLifecycle(event: Extract<VmEvent, { type: "domain" }>): void {
		if (event.event !== "lifecycle") return;
		const line = lifecycleLine(event.detail);
		const machine = this.cache.get(event.name);
		if (/^Started\b/.test(event.detail)) {
			if (machine) this.runtime?.set(machine.id, event.at);
			this.addresses.forget(event.name);
			this.addresses.poke(event.name);
		} else if (/^(Stopped|Crashed|Shutdown)\b/.test(event.detail)) {
			// "Shutdown Finished" and "Stopped Destroyed" arrive together for one stop: one line.
			if (/^Stopped|^Crashed/.test(event.detail)) {
				if (machine) this.runtime?.stopped(machine.id, event.at);
				this.addresses.forget(event.name);
				this.liveSeen.delete(event.name);
			}
		}
		if (!line) return;
		if (line.message === "Machine stopped") {
			const last = this.lastStopLine.get(event.name) ?? 0;
			if (event.at - last < 5_000) return;
			this.lastStopLine.set(event.name, event.at);
		}
		this.record(event.name, line.level, "libvirt", line.message);
	}

	/** Reads one machine again and emits `upsert` or `remove` when it differs from the cache. */
	private readOne(name: string): Promise<void> {
		const inFlight = this.reading.get(name);
		if (inFlight) {
			// That read may have begun before the change that made this call (a resize, a snapshot): one more follows it.
			this.dirty.add(name);
			return inFlight;
		}
		const read = (async () => {
			do {
				this.dirty.delete(name);
				await this.readOnce(name);
			} while (this.dirty.has(name));
		})().finally(() => this.reading.delete(name));
		this.reading.set(name, read);
		return read;
	}

	private async readOnce(name: string): Promise<void> {
		let detail: MachineDetail | null;
		try {
			detail = await this.driver.get(name);
		} catch (error) {
			if (error instanceof NeoError && error.code === "INVALID") return;
			throw error;
		}
		if (!detail) {
			this.endShutdownWait(name, null);
			this.forgetMachine(name);
			if (this.cache.delete(name)) this.emit({ kind: "remove", name });
			return;
		}
		const machine = Machine.parse(detail);
		this.endShutdownWait(name, machine.state);
		const before = this.cache.get(name);
		this.cache.set(name, machine);
		if (
			machine.state === "paused" &&
			machine.pausedReason === "ioerror" &&
			before?.pausedReason !== "ioerror"
		)
			this.record(
				name,
				"error",
				"libvirt",
				"Paused: the host is out of disk space",
			);
		if (machine.state === "stopped")
			this.runtime?.reconcileStopped(machine.id, this.clock());
		if (!before || !same(before, machine)) this.emitUpsert(machine);
	}

	/**
	 * Whether the machine is between two boxes (a move is under way, or being taken back): for a moment no box defines it, and that is
	 * not a deletion. Its history (log, start time) stays with its UUID; a machine that the owner deleted loses it as before (the row of a
	 * move that is done is `kept`, and then a missing machine is a deleted one).
	 */
	private inTransit(id: string): boolean {
		const row = this.originals.get(id);
		return row !== null && row.state !== "kept";
	}

	/** A machine that is gone: its log, start time and address go with it. */
	private forgetMachine(name: string): void {
		const machine = this.cache.get(name);
		if (machine && !this.inTransit(machine.id)) {
			this.log?.forget(machine.id);
			this.runtime?.forget(machine.id);
		}
		this.addresses.forget(name);
		this.liveSeen.delete(name);
		this.lastStopLine.delete(name);
	}

	/** Reads of the whole list are numbered as they are asked: one that answers after a later one is old news. */
	private listAsked = 0;
	private listApplied = 0;

	/** Reloads the whole list: a fresh snapshot (`diff` false) or only the differences (true). */
	private async reload(diff: boolean): Promise<void> {
		// A domain made outside neo may have a name or a title the API cannot show: it is left out, not allowed to break the list.
		const asked = ++this.listAsked;
		const machines = (await this.driver.list()).filter(
			(m) => Machine.safeParse(m).success,
		);
		if (asked < this.listApplied) {
			// whoever wanted a fresh snapshot still gets one
			if (!diff) this.emit({ kind: "snapshot", machines: this.list() });
			return;
		}
		this.listApplied = asked;
		const next = new Map(machines.map((m) => [m.name, m]));
		const before = new Map(this.cache);
		this.cache.clear();
		this.hasLoaded = true;
		for (const [name, machine] of next) {
			this.cache.set(name, machine);
			this.endShutdownWait(name, machine.state);
		}
		if (!diff) {
			for (const machine of this.cache.values())
				this.liveSeen.set(machine.name, JSON.stringify(this.view(machine)));
			this.emit({ kind: "snapshot", machines: this.list() });
			return;
		}
		for (const [name, machine] of next) {
			const old = before.get(name);
			if (!old || !same(old, machine)) this.emitUpsert(machine);
		}
		for (const name of before.keys())
			if (!next.has(name)) {
				const gone = before.get(name);
				if (gone && !this.inTransit(gone.id)) {
					this.log?.forget(gone.id);
					this.runtime?.forget(gone.id);
				}
				this.addresses.forget(name);
				this.emit({ kind: "remove", name });
			}
	}
}

const same = (a: Machine, b: Machine): boolean =>
	JSON.stringify(a) === JSON.stringify(b);

/** Why a power action cannot be done in this state; null when it can. */
export function powerRefusal(
	name: string,
	state: MachineState,
	action: PowerAction,
): string | null {
	switch (action) {
		case "start":
			// A crashed domain is still active in libvirt: start is refused until it is switched off.
			return state === "stopped" ? null : `${name} is already running`;
		case "shutdown":
		case "reboot":
		case "pause":
			return state === "running" ? null : `${name} is not running`;
		case "forceOff":
			return state === "stopped" ? `${name} is not running` : null;
		case "resume":
			return state === "paused" ? null : `${name} is not paused`;
	}
}
