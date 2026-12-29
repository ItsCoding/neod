import type { HostDrivers } from "@neo/host";
import {
	type ActivityBoxState,
	type BoxId,
	DISK_LOCAL_FS_TYPES,
	type Filesystem,
	type JobKind,
	type JobView,
	mountPointOf,
	NeoError,
	NormalisedAbsolutePath,
} from "@neo/shared";
import { hostZone, lastPlanned } from "../backups/time.js";
import type { JobService } from "../jobs/service.js";
import type { StorageService } from "../storage/service.js";
import {
	DISK_BOX_KEEP_ROOT_MS,
	type DiskScanOrigin,
	type DiskScanRow,
	type DiskStore,
} from "./store.js";

// The Disk app's service (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4): the list of file systems, starting and
// stopping a scan (one job at a time for each computer: their disks are not the same), and the nightly scan at 04:00 host time. The
// scan itself is the `disk.scan` job.

const EVERY_DAY = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
/** Host time. */
export const NIGHTLY_TIME = "04:00";
/** Work that must not share the disk with a scan: the nightly scan waits for it. */
export const BUSY_KINDS: readonly JobKind[] = [
	"vm.backup",
	"volume.backup",
	"autoupdate.run",
	"image.build",
];
/** The same on a second box: of the kinds above only a backup of a machine works there, and a machine may come, go or be restored. */
const BUSY_KINDS_ON_BOX: readonly JobKind[] = [
	...BUSY_KINDS,
	"vm.restore",
	"machine.move",
];
/** While it waits, it asks again this often, and it gives up for the night after this long. */
export const WAIT_POLL_MS = 5 * 60_000;
export const WAIT_GIVE_UP_MS = 3 * 60 * 60_000;
/** What one scan job takes at most (`DiskScanParams`). */
const MAX_ROOTS = 40;
/** A night that neo missed (it was down) is caught up until this long after 04:00, later it waits for the next one. */
const CATCH_UP_MS = 6 * 60 * 60_000;

/** Half of a surrogate pair: no text, and an address cannot be made of it. */
const HALF_CHARACTER = /\p{Surrogate}/u;

/** What the Disk app knows of the second boxes: the ones it shows, and what each last said of its file systems. */
export interface DiskBoxes {
	list(): { id: BoxId; name: string }[];
	/** NOT_FOUND for a box there is not. */
	filesystems(box: BoxId): {
		/** `fstype` is not known of a list that was read back from the history. */
		mounts: readonly {
			mount: string;
			fstype?: string;
			usedBytes: number;
			totalBytes: number;
		}[];
		state: ActivityBoxState;
		/** When the box last said so. */
		asOf: number | null;
	};
	/** Whether its hardware is being measured now: no scan starts beside that. */
	measured?(box: BoxId): boolean;
}

/** How far the night's scan of one computer is. */
interface Night {
	/** The planned time that is settled: scanned, given up or not needed. */
	slot: number | null;
	/** The planned time `waitStart` and `lastCheck` are of. */
	planned: number | null;
	waitStart: number | null;
	lastCheck: number;
}

export interface DiskServiceDeps {
	store: DiskStore;
	jobs: Pick<
		JobService,
		"start" | "list" | "cancel" | "activeParams" | "activeOn"
	>;
	/** Only `activity.facts()` (the local file systems with their space) is used. */
	host: Pick<HostDrivers, "activity">;
	/** The NAS shares neo manages (their mount points and space). Without it there are no NAS roots. */
	storage?: Pick<StorageService, "list">;
	/** Absent: this server is the only computer (the feature `activity` is off, or there is no second box). */
	boxes?: DiskBoxes;
	clock: () => number;
	/** The host's time zone (default: the system's). */
	zone?: string;
	/** One line for the log (the nightly scan gave up waiting). */
	log?: (line: string) => void;
	onError: (what: string, error: unknown) => void;
	/** Default 60 s. */
	tickMs?: number;
	/** The first tick after `start()`. Default 60 s. */
	firstDelayMs?: number;
	/** False: not yet (the catch-up gate after neo started); the tick does nothing. Default: always. */
	gate?: () => boolean;
}

export interface DiskStatus {
	running: JobView | null;
	/** The other computers that are being scanned now. */
	others: BoxId[];
	/** Of a second box: whether it answers, and how old what is known of its file systems is. Null for this server. */
	box: { state: ActivityBoxState; asOf: number | null } | null;
	roots: { root: string; kind: "local" | "nas"; last: DiskScanRow | null }[];
}

const percent = (used: number, size: number): number =>
	size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0;

const localFs = (m: {
	mount: string;
	fstype?: string;
	usedBytes: number;
	totalBytes: number;
}): Filesystem => ({
	mount: m.mount,
	device: "",
	fsType: m.fstype ?? "",
	kind: "local",
	sizeBytes: m.totalBytes,
	usedBytes: m.usedBytes,
	freeBytes: Math.max(0, m.totalBytes - m.usedBytes),
	usedPercent: percent(m.usedBytes, m.totalBytes),
});

export class DiskService {
	private readonly nights = new Map<BoxId, Night>();
	private busy = false;
	private readonly starting = new Map<
		BoxId,
		{ root: string | undefined; promise: Promise<{ jobId: string }> }
	>();
	/** The computers a scan job is at work with, also after it was stopped: the walk there takes up to a minute to end. */
	private readonly walks = new Set<BoxId>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private first: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly deps: DiskServiceDeps) {}

	/** On start: scans that a stopped neo left running are over. How many. */
	recover(): number {
		let ended = 0;
		for (const box of this.deps.store.boxes())
			ended += this.deps.store.failRunning(
				box,
				"neod restarted while this scan ran",
			);
		return ended;
	}

	/** What the owner calls a second box. NOT_FOUND for one there is not: nothing is said or done about it. */
	private nameOf(box: BoxId): string {
		const name = this.deps.boxes?.list().find((b) => b.id === box)?.name;
		if (name === undefined)
			throw new NeoError("NOT_FOUND", "There is no such box");
		return name;
	}

	/** Throws NOT_FOUND for a box there is not. This server always is. */
	assertKnown(box: BoxId): void {
		if (box !== "local") this.nameOf(box);
	}

	/** The local file systems of a second box that its helper can scan, as it last told them. It has no NAS part. */
	private boxFilesystems(box: BoxId): Filesystem[] {
		this.assertKnown(box);
		const told = new Map<string, Filesystem>();
		for (const m of this.deps.boxes?.filesystems(box).mounts ?? []) {
			const scannable =
				m.fstype === undefined
					? this.deps.store.lastRun(box, m.mount) !== undefined
					: DISK_LOCAL_FS_TYPES.includes(m.fstype);
			if (!scannable || m.totalBytes <= 0 || told.has(m.mount)) continue;
			// what could not be asked for by its path is not offered
			if (
				HALF_CHARACTER.test(m.mount) ||
				!NormalisedAbsolutePath.safeParse(m.mount).success
			)
				continue;
			told.set(m.mount, localFs(m));
		}
		return [...told.values()];
	}

	/**
	 * The file systems of a computer with their space: every local one the helper can scan and, on this server, every mounted NAS
	 * share.
	 */
	async filesystems(box: BoxId): Promise<Filesystem[]> {
		if (box !== "local") return this.boxFilesystems(box);
		const out: Filesystem[] = [];
		try {
			const facts = await this.deps.host.activity.facts();
			for (const m of facts.mounts) {
				if (!DISK_LOCAL_FS_TYPES.includes(m.fstype) || m.totalBytes <= 0)
					continue;
				out.push(localFs(m));
			}
		} catch (error) {
			this.deps.onError("the list of file systems", error);
		}
		try {
			for (const share of (await this.deps.storage?.list()) ?? []) {
				const { status, spec } = share;
				if (
					share.foreign ||
					status.state !== "mounted" ||
					status.sizeBytes === null ||
					status.freeBytes === null ||
					status.sizeBytes <= 0
				)
					continue;
				const used = Math.max(0, status.sizeBytes - status.freeBytes);
				out.push({
					mount: mountPointOf(spec.name),
					device: `${spec.server}:${spec.export}`,
					fsType: "nfs",
					kind: "nas",
					sizeBytes: status.sizeBytes,
					usedBytes: used,
					freeBytes: status.freeBytes,
					usedPercent: percent(used, status.sizeBytes),
				});
			}
		} catch (error) {
			this.deps.onError("the list of NAS shares", error);
		}
		return out;
	}

	/** The scan jobs that run now, by the computer they are of. */
	private runningJobs(): Map<BoxId, JobView> {
		const boxes = new Map(
			this.deps.jobs
				.activeParams("disk.scan")
				.map(({ id, params }) => [
					id,
					(params as { box?: BoxId } | null)?.box ?? "local",
				]),
		);
		return new Map(
			this.deps.jobs
				.list({ active: true, kind: "disk.scan" })
				.map((job) => [boxes.get(job.id) ?? "local", job]),
		);
	}

	private running(box: BoxId): JobView | null {
		return this.runningJobs().get(box) ?? null;
	}

	/** Why a second box cannot be scanned now, or null. */
	private notNow(box: BoxId): string | null {
		const name = this.nameOf(box);
		const state = this.deps.boxes?.filesystems(box).state;
		if (state === "live") return null;
		return state === "old"
			? `${name} runs another release of neod. Its disks can be scanned once both run the same one.`
			: `${name} is offline`;
	}

	/**
	 * Starts the scan job: of one root (a local file system or a mounted NAS share) or, without one, of every local file system of
	 * the computer. One scan at a time on each.
	 */
	startScan(input: {
		box?: BoxId;
		root?: string;
		origin?: DiskScanOrigin;
	}): Promise<{ jobId: string }> {
		const box = input.box ?? "local";
		if (this.running(box))
			return Promise.reject(
				new NeoError("CONFLICT", "A scan is already running"),
			);
		// The computer's helper does one walk at a time and would refuse this one.
		if (this.walks.has(box))
			return Promise.reject(
				new NeoError(
					"CONFLICT",
					"The scan that was stopped is still ending. Try again in a minute.",
				),
			);
		// A start that is still on its way (the list of file systems is read first): a second call for the same root at the same
		// moment, from the schedule and a click or from two tabs, gets that start's job instead of making another one. A call for
		// another root (or for all disks against one root) would be handed a job that does something else: it is a CONFLICT.
		const starting = this.starting.get(box);
		if (starting) {
			if (starting.root === input.root) return starting.promise;
			return Promise.reject(
				new NeoError("CONFLICT", "A scan is already starting"),
			);
		}
		const promise = this.begin(box, input).finally(() => {
			this.starting.delete(box);
		});
		this.starting.set(box, { root: input.root, promise });
		return promise;
	}

	private async begin(
		box: BoxId,
		input: { root?: string; origin?: DiskScanOrigin },
	): Promise<{ jobId: string }> {
		const refusal = box === "local" ? null : this.notNow(box);
		if (refusal) throw new NeoError("UNAVAILABLE", refusal);
		const all = await this.filesystems(box);
		const picked = input.root
			? all.filter((f) => f.mount === input.root)
			: all.filter((f) => f.kind === "local");
		if (input.root && picked.length === 0)
			throw new NeoError("INVALID", "The Disk app cannot scan that folder");
		if (picked.length === 0)
			throw new NeoError("NOT_FOUND", "There is no local file system to scan");
		const job = await this.deps.jobs.start("disk.scan", {
			...(box === "local" ? {} : { box, boxName: this.nameOf(box) }),
			roots: picked
				.slice(0, MAX_ROOTS)
				.map((f) => ({ root: f.mount, kind: f.kind })),
			origin: input.origin ?? "manual",
		});
		return { jobId: job.id };
	}

	async stopScan(box: BoxId = "local"): Promise<void> {
		const job = this.running(box);
		if (!job) throw new NeoError("NOT_FOUND", "No scan is running");
		await this.deps.jobs.cancel(job.id);
	}

	/** The scan job begins to work with a computer. */
	walkBegan(box: BoxId): void {
		this.walks.add(box);
	}

	/** It is through with it, however it ended. */
	walkEnded(box: BoxId): void {
		this.walks.delete(box);
	}

	/**
	 * Removes the scans of the file systems a second box has not named for 30 days (every night scans the ones it names). While it is
	 * away, or has not said yet what it has, nothing is known and nothing goes. The roots that went.
	 */
	dropUnnamed(box: BoxId): string[] {
		if (box === "local") return [];
		const told = this.deps.boxes?.filesystems(box);
		if (told?.state !== "live" || told.mounts.length === 0) return [];
		return this.deps.store.dropRoots(
			box,
			told.mounts.map((m) => m.mount),
			this.deps.clock() - DISK_BOX_KEEP_ROOT_MS,
		);
	}

	/** The scan of a computer that runs now, and for every root of it the last run (done, incomplete or failed). */
	async status(box: BoxId): Promise<DiskStatus> {
		const roots = (await this.filesystems(box)).map((f) => ({
			root: f.mount,
			kind: f.kind,
			last: this.deps.store.lastRun(box, f.mount) ?? null,
		}));
		const { state, asOf } =
			(box === "local" ? undefined : this.deps.boxes?.filesystems(box)) ?? {};
		const running = this.runningJobs();
		return {
			running: running.get(box) ?? null,
			others: [...running.keys()].filter((other) => other !== box),
			box: state ? { state, asOf: asOf ?? null } : null,
			roots,
		};
	}

	/**
	 * One pass of the nightly schedule: at 04:00 of this server a scan of every local file system of each computer starts, once a day.
	 * A scan that started after 04:00 today counts for the night (a manual one or one of a NAS share does not). While a VM backup, a
	 * volume backup, an update run or an image build runs it waits (asking again every 5 minutes) and gives up for the night after 3
	 * hours. neo started within 6 hours after 04:00 catches the night up. A second box waits only for the jobs that work on it. One
	 * that is away is not woken: it is scanned if it comes within those 6 hours, else the night passes without a word. Never throws.
	 */
	async tick(now: number = this.deps.clock()): Promise<void> {
		if (this.busy || (this.deps.gate && !this.deps.gate())) return;
		this.busy = true;
		try {
			for (const box of [
				"local",
				...(this.deps.boxes?.list() ?? []).map((b) => b.id),
			])
				await this.nightly(box, now).catch((error: unknown) =>
					this.deps.onError("the nightly disk scan", error),
				);
		} finally {
			this.busy = false;
		}
	}

	private nightOf(box: BoxId): Night {
		let night = this.nights.get(box);
		if (!night) {
			night = { slot: null, planned: null, waitStart: null, lastCheck: 0 };
			this.nights.set(box, night);
		}
		return night;
	}

	/** The jobs a scan of this computer waits for: here every one of them, as its process runs here. */
	private busyKinds(box: BoxId): JobKind[] {
		const active =
			box === "local"
				? this.deps.jobs.list({ active: true })
				: this.deps.jobs.activeOn(box);
		const busy = box === "local" ? BUSY_KINDS : BUSY_KINDS_ON_BOX;
		return active.map((j) => j.kind).filter((k) => busy.includes(k));
	}

	private async nightly(box: BoxId, now: number): Promise<void> {
		const night = this.nightOf(box);
		const planned = lastPlanned(
			now,
			NIGHTLY_TIME,
			[...EVERY_DAY],
			this.deps.zone ?? hostZone(),
		);
		if (
			planned === null ||
			now - planned >= CATCH_UP_MS ||
			planned === night.slot
		)
			return;
		// a night that waited and was cut off (the box went away) says nothing about how long this one has waited
		if (night.planned !== planned) {
			night.planned = planned;
			night.waitStart = null;
		}
		// Only a nightly scan of the local disks is the night's scan: a NAS share, or a scan someone started by hand (the night then
		// still gets its own, so Home compares night with night), says nothing about it.
		const last = this.deps.store.lastStartedAt(box, "local", "nightly");
		if (last !== null && last >= planned) {
			night.slot = planned;
			return;
		}
		if (box !== "local") {
			// Off, on another release, being measured, or it has not said what it has yet: still due, looked at again at the next tick.
			if (this.notNow(box) !== null || this.deps.boxes?.measured?.(box)) return;
			if (this.boxFilesystems(box).length === 0) return;
		}
		if (night.waitStart !== null && now - night.lastCheck < WAIT_POLL_MS)
			return;
		night.lastCheck = now;
		if (this.running(box)) {
			night.slot = planned;
			night.waitStart = null;
			return;
		}
		// a scan that was stopped still ends there: looked at again at the next tick
		if (this.walks.has(box)) return;
		if (this.busyKinds(box).length > 0) {
			night.waitStart ??= now;
			if (now - night.waitStart >= WAIT_GIVE_UP_MS) {
				this.deps.log?.(
					box === "local"
						? "The nightly disk scan gave up: a backup, an update or an image build kept running for 3 hours. It tries again tomorrow night."
						: `The nightly disk scan of ${this.nameOf(box)} gave up: a backup, a restore or a move of a machine there kept running for 3 hours. It tries again tomorrow night.`,
				);
				night.slot = planned;
				night.waitStart = null;
			}
			return;
		}
		// A slot is tried once: a failed start is not repeated every minute.
		night.slot = planned;
		night.waitStart = null;
		if ((await this.filesystems(box)).every((f) => f.kind !== "local")) return;
		await this.startScan({ box, origin: "nightly" });
	}

	/** The box was taken off the list: its scan ends. */
	async forgetBox(box: BoxId): Promise<void> {
		this.nights.delete(box);
		const job = this.running(box);
		if (box !== "local" && job) await this.deps.jobs.cancel(job.id);
	}

	start(): void {
		if (this.timer) return;
		this.first = setTimeout(
			() => void this.tick(),
			this.deps.firstDelayMs ?? 60_000,
		);
		this.first.unref();
		this.timer = setInterval(
			() => void this.tick(),
			this.deps.tickMs ?? 60_000,
		);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		if (this.first) clearTimeout(this.first);
		this.timer = null;
		this.first = null;
	}
}
