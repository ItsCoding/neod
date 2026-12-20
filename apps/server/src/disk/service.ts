import type { HostDrivers } from "@neo/host";
import {
	DISK_LOCAL_FS_TYPES,
	type Filesystem,
	type JobKind,
	type JobView,
	mountPointOf,
	NeoError,
} from "@neo/shared";
import { hostZone, lastPlanned } from "../backups/time.js";
import type { JobService } from "../jobs/service.js";
import type { StorageService } from "../storage/service.js";
import type { DiskScanOrigin, DiskScanRow, DiskStore } from "./store.js";

// The Disk app's service (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4): the list of file systems, starting and
// stopping a scan (one job at a time), and the nightly scan at 04:00 host time. The scan itself is the `disk.scan` job.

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
/** While it waits, it asks again this often, and it gives up for the night after this long. */
export const WAIT_POLL_MS = 5 * 60_000;
export const WAIT_GIVE_UP_MS = 3 * 60 * 60_000;
/** A night that neo missed (it was down) is caught up until this long after 04:00, later it waits for the next one. */
const CATCH_UP_MS = 6 * 60 * 60_000;

export interface DiskServiceDeps {
	store: DiskStore;
	jobs: Pick<JobService, "start" | "list" | "cancel">;
	/** Only `activity.facts()` (the local file systems with their space) is used. */
	host: Pick<HostDrivers, "activity">;
	/** The NAS shares neo manages (their mount points and space). Without it there are no NAS roots. */
	storage?: Pick<StorageService, "list">;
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
	roots: { root: string; kind: "local" | "nas"; last: DiskScanRow | null }[];
}

const percent = (used: number, size: number): number =>
	size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0;

export class DiskService {
	private slot: number | null = null;
	private waitStart: number | null = null;
	private lastCheck = 0;
	private busy = false;
	private starting: {
		root: string | undefined;
		promise: Promise<{ jobId: string }>;
	} | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private first: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly deps: DiskServiceDeps) {}

	/** On start: scans that a stopped neo left running are over. How many. */
	recover(): number {
		return this.deps.store.failRunning("neod restarted while this scan ran");
	}

	/** Every local file system the helper can scan and every mounted NAS share, with their space. */
	async filesystems(): Promise<Filesystem[]> {
		const out: Filesystem[] = [];
		try {
			const facts = await this.deps.host.activity.facts();
			for (const m of facts.mounts) {
				if (!DISK_LOCAL_FS_TYPES.includes(m.fstype) || m.totalBytes <= 0)
					continue;
				out.push({
					mount: m.mount,
					device: "",
					fsType: m.fstype,
					kind: "local",
					sizeBytes: m.totalBytes,
					usedBytes: m.usedBytes,
					freeBytes: Math.max(0, m.totalBytes - m.usedBytes),
					usedPercent: percent(m.usedBytes, m.totalBytes),
				});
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

	private running(): JobView | null {
		return this.deps.jobs.list({ active: true, kind: "disk.scan" })[0] ?? null;
	}

	/**
	 * Starts the scan job: of one root (a local file system or a mounted NAS share) or, without one, of every local file system.
	 * One scan at a time.
	 */
	startScan(input: {
		root?: string;
		origin?: DiskScanOrigin;
	}): Promise<{ jobId: string }> {
		if (this.running())
			return Promise.reject(
				new NeoError("CONFLICT", "A scan is already running"),
			);
		// A start that is still on its way (the list of file systems is read first): a second call for the same root at the same
		// moment, from the schedule and a click or from two tabs, gets that start's job instead of making another one. A call for
		// another root (or for all disks against one root) would be handed a job that does something else: it is a CONFLICT.
		if (this.starting) {
			if (this.starting.root === input.root) return this.starting.promise;
			return Promise.reject(
				new NeoError("CONFLICT", "A scan is already starting"),
			);
		}
		const promise = this.begin(input).finally(() => {
			this.starting = null;
		});
		this.starting = { root: input.root, promise };
		return promise;
	}

	private async begin(input: {
		root?: string;
		origin?: DiskScanOrigin;
	}): Promise<{ jobId: string }> {
		const all = await this.filesystems();
		const picked = input.root
			? all.filter((f) => f.mount === input.root)
			: all.filter((f) => f.kind === "local");
		if (input.root && picked.length === 0)
			throw new NeoError("INVALID", "The Disk app cannot scan that folder");
		if (picked.length === 0)
			throw new NeoError("NOT_FOUND", "There is no local file system to scan");
		const job = await this.deps.jobs.start("disk.scan", {
			roots: picked.map((f) => ({ root: f.mount, kind: f.kind })),
			origin: input.origin ?? "manual",
		});
		return { jobId: job.id };
	}

	async stopScan(): Promise<void> {
		const job = this.running();
		if (!job) throw new NeoError("NOT_FOUND", "No scan is running");
		await this.deps.jobs.cancel(job.id);
	}

	/** The scan that runs now, and for every root the last run (done, incomplete or failed). */
	async status(): Promise<DiskStatus> {
		const roots = (await this.filesystems()).map((f) => ({
			root: f.mount,
			kind: f.kind,
			last: this.deps.store.lastRun(f.mount) ?? null,
		}));
		return { running: this.running(), roots };
	}

	/**
	 * One pass of the nightly schedule: at 04:00 host time a scan of every local file system starts, once a day. A scan that
	 * started after 04:00 today counts for the night (a manual one or one of a NAS share does not). While a VM backup, a volume backup, an update run or an
	 * image build runs it waits (asking again every 5 minutes) and gives up for the night after 3 hours. neo started within
	 * 6 hours after 04:00 catches the night up. Never throws.
	 */
	async tick(now: number = this.deps.clock()): Promise<void> {
		if (this.busy || (this.deps.gate && !this.deps.gate())) return;
		this.busy = true;
		try {
			await this.nightly(now);
		} catch (error) {
			this.deps.onError("the nightly disk scan", error);
		} finally {
			this.busy = false;
		}
	}

	private async nightly(now: number): Promise<void> {
		const planned = lastPlanned(
			now,
			NIGHTLY_TIME,
			[...EVERY_DAY],
			this.deps.zone ?? hostZone(),
		);
		if (
			planned === null ||
			now - planned >= CATCH_UP_MS ||
			planned === this.slot
		)
			return;
		// Only a nightly scan of the local disks is the night's scan: a NAS share, or a scan someone started by hand (the night then
		// still gets its own, so Home compares night with night), says nothing about it.
		const last = this.deps.store.lastStartedAt("local", "nightly");
		if (last !== null && last >= planned) {
			this.slot = planned;
			return;
		}
		if (this.waitStart !== null && now - this.lastCheck < WAIT_POLL_MS) return;
		this.lastCheck = now;
		const active = this.deps.jobs.list({ active: true });
		if (active.some((j) => j.kind === "disk.scan")) {
			this.slot = planned;
			this.waitStart = null;
			return;
		}
		if (active.some((j) => BUSY_KINDS.includes(j.kind))) {
			this.waitStart ??= now;
			if (now - this.waitStart >= WAIT_GIVE_UP_MS) {
				this.deps.log?.(
					"The nightly disk scan gave up: a backup, an update or an image build kept running for 3 hours. It tries again tomorrow night.",
				);
				this.slot = planned;
				this.waitStart = null;
			}
			return;
		}
		// A slot is tried once: a failed start is not repeated every minute.
		this.slot = planned;
		this.waitStart = null;
		if ((await this.filesystems()).every((f) => f.kind !== "local")) return;
		await this.startScan({ origin: "nightly" });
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
