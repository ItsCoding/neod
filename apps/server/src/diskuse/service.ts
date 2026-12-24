import {
	DISK_APP_DAY_MAX,
	DISK_APP_DAYS_KEPT,
	DISK_DRIVE_DAYS_KEPT,
	DiskCounters,
	type DiskDayKey,
	type DriveDay,
	type DriveKey,
	DriveList,
} from "@neo/shared";
import { z } from "zod";
import { PruneClock } from "../activity/procs/history-store.js";
import { writeWithoutWaiting } from "../activity/tiers.js";
import { hostZone } from "../backups/time.js";
import type { Db } from "../db/open.js";
import {
	type AppRef,
	appOfGroup,
	type ContainerName,
	containerName,
	dockerScopeId,
	REST_ROWS,
} from "./apps.js";
import { type DriveCounts, driveKey } from "./contract.js";
import {
	dayKey,
	dayLength,
	daysUpTo,
	fullDays,
	shiftDay,
	splitByDay,
} from "./days.js";
import {
	addBytes,
	advance,
	keepRecent,
	type MeterInterval,
	MeterState,
} from "./meter.js";
import {
	type AppSum,
	type Changes,
	type DaySum,
	DiskUseStore,
	type OwnSum,
} from "./store.js";

// The counting of disk use (Disk > Drives "written per day", Activity > Disk use): one look a minute at every box that can be
// asked, the difference to the look before added to local days, the sums written every ten minutes, at midnight and at the stop.
// What is not written yet is in every answer. A look is stored as the raw counters it was counted up to, in one transaction with
// the sums, so a restart of neod or of a box loses nothing that was written before it.

export const LOOK_EVERY_MS = 60_000;
export const FLUSH_EVERY_MS = 10 * 60_000;
const FIRST_LOOK_MS = 5000;
/** Docker is asked for names at most this often, and only when a container it has not named shows up. */
const NAMES_EVERY_MS = 30_000;
/** Nothing is consumed this long while the drives of a box cannot be listed, or its containers cannot be named. */
const WAIT_MS = 10 * 60_000;
/** A drive that the list did not have is asked for again after this long. */
const DRIVES_AGAIN_MS = 3_600_000;
const DRIVE_UNSEEN_MS = 90 * 86_400_000;
const DEBT_LOG_BYTES = 1e9;

/** How the counting reaches one box. */
export interface BoxSource {
	/** `DiskCounters`; parsed here (a box's answer is input from outside). */
	counters(): Promise<unknown>;
	/** `disk.drives` of the box's helper; parsed here. */
	drives(): Promise<unknown>;
	/** Every container of the box, running or not. */
	containers(): Promise<
		readonly {
			id: string;
			name: string;
			project: string | null;
			labels?: Record<string, string>;
		}[]
	>;
}

export interface DiskUseDeps {
	db: Db;
	source(box: string): BoxSource;
	/** The boxes the server keeps, "local" first; `online`: it can be asked now. */
	boxes(): readonly { id: string; online: boolean }[];
	/** False: the list of boxes is not the whole one (the boxes are switched off), so no rows are removed. */
	removes?: boolean;
	clock: () => number;
	/** For the flush and the prune; default `performance.now`. */
	monotonic?: () => number;
	zone?: string;
	log(line: string): void;
	onError(what: string, error: unknown): void;
}

const Stored = z.strictObject({
	meter: MeterState,
	since: z.number().int().nullable(),
	drives: z.strictObject({
		/** The boot the ids are of: `diskseq` starts again with every boot. */
		bootId: z.string(),
		/** `<kernel name>:<diskseq>` to the drive's id; empty: the list of drives did not have it. */
		ids: z.record(z.string(), z.string()),
		/** The drives of the boot before: only they are covered for the time the box was off. */
		earlier: z.array(z.string()),
	}),
});
type Stored = z.infer<typeof Stored>;

interface Box {
	meter: MeterState | null;
	since: number | null;
	drives: Stored["drives"];
	names: Map<string, ContainerName>;
	namesAt: number;
	/** Since when Docker could not say the names. */
	namesFailedAt: number | null;
	drivesAt: number;
	drivesFailedAt: number | null;
	/** The drives of the last look, to tell when they are others. */
	seen: string | null;
	busy: boolean;
	failing: boolean;
	debtDay: string | null;
	refusedDay: string | null;
	// not written yet
	dirty: boolean;
	apps: Map<string, AppSum>;
	days: Map<string, DaySum>;
	own: Map<string, OwnSum>;
	/** The app rows each day has, stored or not (for `DISK_APP_DAY_MAX`). */
	rows: Map<DiskDayKey, Set<string>>;
}

export interface CountedApp {
	kind: AppSum["kind"];
	app: string;
	part: string;
	readBytes: number;
	writtenBytes: number;
}

const rowKey = (ref: AppRef): string => `${ref.kind}\0${ref.app}\0${ref.part}`;
const isRest = (kind: AppSum["kind"]): boolean =>
	kind === "ended" || kind === "host" || kind === "system";

export class DiskUseService implements DriveCounts {
	private readonly store: DiskUseStore;
	private readonly state = new Map<string, Box>();
	private readonly listeners = new Set<(box: string) => void>();
	private readonly pruneClock = new PruneClock();
	private readonly zone: string;
	private readonly monotonic: () => number;
	private readonly startedAt: number;
	private stopTimers: () => void = () => {};
	private flushedAt: number;
	/** Whether the clock was read before by this process: the first reading has nothing to agree with. */
	private clockRead = false;
	private stopped = false;

	constructor(private readonly deps: DiskUseDeps) {
		this.store = new DiskUseStore(deps.db);
		this.zone = deps.zone ?? hostZone();
		this.monotonic = deps.monotonic ?? (() => performance.now());
		this.flushedAt = this.monotonic();
		this.startedAt = this.flushedAt;
	}

	// ---- life ----

	start(): void {
		this.stopped = false;
		this.boxesChanged();
		const first = setTimeout(() => this.tick(), FIRST_LOOK_MS);
		const every = setInterval(() => this.tick(), LOOK_EVERY_MS);
		first.unref();
		every.unref();
		this.stopTimers = () => {
			clearTimeout(first);
			clearInterval(every);
		};
	}

	/** Writes what is not written yet. A look that is still running is thrown away: the next start reads it again. */
	stop(): void {
		this.stopped = true;
		this.stopTimers();
		const changes = this.changes();
		if (!changes) return;
		try {
			this.store.flush(changes, (day) => dayLength(day, this.zone));
			this.written();
		} catch (error) {
			this.deps.onError("the last disk use sums were not written", error);
		}
	}

	/** One look at every box that can be asked, each on its own, and the flush when it is due. */
	tick(): void {
		// a throw in a timer would end the server
		try {
			for (const box of this.deps.boxes())
				if (box.online) void this.look(box.id);
			if (this.monotonic() - this.flushedAt >= FLUSH_EVERY_MS) this.flush();
		} catch (error) {
			this.deps.onError("disk use was not counted", error);
		}
	}

	/** Boxes that were removed lose their rows. */
	boxesChanged(): void {
		if (this.deps.removes === false) return;
		const listed = new Set(this.deps.boxes().map((b) => b.id));
		for (const id of new Set([...this.state.keys(), ...this.store.boxes()]))
			if (id !== "local" && !listed.has(id)) this.forgetBox(id);
	}

	forgetBox(id: string): void {
		this.state.delete(id);
		try {
			this.store.forgetBox(id);
		} catch (error) {
			// the next change of the boxes, or the next start, takes them
			this.deps.onError("the disk use of a removed box stays", error);
		}
	}

	// ---- a look ----

	async look(id: string): Promise<void> {
		if (this.stopped) return;
		let box: Box | undefined;
		try {
			box = this.box(id);
			if (box.busy) return;
			box.busy = true;
			await this.read(id, box);
			box.failing = false;
		} catch (error) {
			// once, until it answers again
			if (!box?.failing && !(box && this.gone(id, box)))
				this.deps.onError(`the disk counters of ${id} were not read`, error);
			if (box) box.failing = true;
		}
		// a second look found it busy and left above: only the one that read frees it
		if (box) box.busy = false;
	}

	private gone(id: string, box: Box): boolean {
		return this.stopped || this.state.get(id) !== box;
	}

	private async read(id: string, box: Box): Promise<void> {
		const source = this.deps.source(id);
		const now = DiskCounters.parse(await source.counters());
		const wall = this.deps.clock();
		if (this.gone(id, box)) return;
		const named = await this.names(box, source, now);
		const ready = await this.driveIds(box, source, now);
		// the first look only starts, so it needs no names
		if ((!named && box.meter) || !ready || this.gone(id, box)) return;
		this.step(id, box, now, wall);
	}

	/**
	 * Whether the look may be counted: every container has a name or none to get, or waiting for Docker (not ready after a boot,
	 * a box whose Docker is not attached yet) has gone on long enough. Without this a whole pause would be nobody's.
	 */
	private async names(
		box: Box,
		source: BoxSource,
		now: DiskCounters,
	): Promise<boolean> {
		const unnamed = now.groups.some(
			(g) =>
				dockerScopeId(g.path) !== null &&
				appOfGroup(g.path, box.names) === null,
		);
		if (!unnamed) {
			box.namesFailedAt = null;
			return true;
		}
		const waited = () =>
			box.namesFailedAt === null ||
			this.monotonic() - box.namesFailedAt >= WAIT_MS;
		if (this.monotonic() - box.namesAt < NAMES_EVERY_MS) return waited();
		box.namesAt = this.monotonic();
		const found = await source.containers().catch(() => null);
		if (!found) {
			box.namesFailedAt ??= this.monotonic();
			return waited();
		}
		box.namesFailedAt = null;
		const alive = new Set(now.groups.map((g) => dockerScopeId(g.path)));
		box.names = new Map([
			// one that Docker forgot and whose cgroup is still there keeps its name
			...[...box.names].filter(([full]) => alive.has(full)),
			...found.map((c) => [c.id, containerName(c)] as const),
		]);
		return true;
	}

	/** Whether the look may be counted: the drives have their ids, or waiting for them has gone on long enough. */
	private async driveIds(
		box: Box,
		source: BoxSource,
		now: DiskCounters,
	): Promise<boolean> {
		// the first look only starts: nothing is put on a drive
		if (!box.meter) return true;
		if (box.drives.bootId !== now.bootId)
			box.drives = {
				bootId: now.bootId,
				ids: {},
				earlier: Object.values(box.drives.ids).filter((id) => id !== ""),
			};
		const again = this.monotonic() - box.drivesAt >= DRIVES_AGAIN_MS;
		const missing = now.disks.filter((d) => {
			const id = box.drives.ids[`${d.name}:${d.seq}`];
			return id === undefined || (id === "" && again);
		});
		box.drives.ids = keepRecent(
			box.drives.ids,
			new Set(now.disks.map((d) => `${d.name}:${d.seq}`)),
		);
		if (missing.length === 0) return true;
		try {
			const list = DriveList.parse(await source.drives());
			box.drivesAt = this.monotonic();
			for (const disk of missing)
				box.drives.ids[`${disk.name}:${disk.seq}`] =
					list.drives.find((d) => d.path === `/dev/${disk.name}`)?.id ?? "";
			box.drivesFailedAt = null;
			return true;
		} catch (error) {
			if (box.drivesFailedAt === null) {
				box.drivesFailedAt = this.monotonic();
				this.deps.onError("the drives of a box were not listed", error);
			}
			return this.monotonic() - box.drivesFailedAt >= WAIT_MS;
		}
	}

	/** Counts a reading. Synchronous, so that a flush never sees the counters without their sums. */
	private step(id: string, box: Box, now: DiskCounters, wall: number): void {
		const prev = box.meter;
		const { state, intervals, held, refused } = advance(
			prev,
			now,
			wall,
			(path) => appOfGroup(path, box.names) !== null,
		);
		box.meter = state;
		if (held) return;
		if (refused) this.noteRefused(id, box, wall);
		box.since ??= wall;
		box.dirty = true;
		for (const interval of intervals) this.add(id, box, now, interval);
		this.noteDebt(id, box, wall);
		this.noteDrives(id, box, now);
		// the first reading, so that a restart has where to count from; and each new day
		if (!prev || dayKey(wall, this.zone) !== dayKey(prev.wallMs, this.zone))
			this.flush();
	}

	private add(
		id: string,
		box: Box,
		now: DiskCounters,
		interval: MeterInterval,
	): void {
		const { from, to } = interval;
		const split = (bytes: number) => splitByDay(from, to, bytes, this.zone);
		for (const drive of interval.drives) {
			const seq = now.disks.find((d) => d.name === drive.name)?.seq;
			const driveId = box.drives.ids[`${drive.name}:${seq}`];
			if (!driveId || (interval.off && !box.drives.earlier.includes(driveId)))
				continue;
			const key = driveKey(id, driveId);
			const reads = split(drive.read);
			split(drive.write).forEach((share, i) => {
				const at = `${key}\0${share.day}`;
				const sum = box.days.get(at) ?? {
					box: id,
					drive: key,
					day: share.day,
					read: 0,
					write: 0,
					coveredMs: 0,
				};
				sum.read = addBytes(sum.read, reads[i]?.bytes ?? 0);
				sum.write = addBytes(sum.write, share.bytes);
				sum.coveredMs += share.ms;
				box.days.set(at, sum);
			});
			const own = box.own.get(key) ?? {
				box: id,
				drive: key,
				driveId,
				bytes: 0,
				since: from,
				seenAt: to,
			};
			own.bytes = addBytes(own.bytes, drive.write);
			own.seenAt = to;
			box.own.set(key, own);
		}
		const count = (ref: AppRef, read: number, write: number): void => {
			const reads = split(read);
			split(write).forEach((share, i) => {
				this.count(id, box, share.day, ref, reads[i]?.bytes ?? 0, share.bytes);
			});
		};
		for (const group of interval.groups) {
			const ref = appOfGroup(group.path, box.names);
			if (ref) count(ref, group.read, group.write);
		}
		count(REST_ROWS.ended, interval.endedRest.read, interval.endedRest.write);
		count(REST_ROWS.host, interval.hostRest.read, interval.hostRest.write);
		count(
			REST_ROWS.system,
			interval.systemRest.read,
			interval.systemRest.write,
		);
	}

	private count(
		id: string,
		box: Box,
		day: DiskDayKey,
		ref: AppRef,
		read: number,
		write: number,
	): void {
		if (read === 0 && write === 0) return;
		let rows = box.rows.get(day);
		if (!rows) {
			rows = new Set(
				this.store
					.apps(id, day)
					.filter((r) => r.day === day)
					.map(rowKey),
			);
			box.rows.set(day, rows);
		}
		let to: AppRef = ref;
		// room is kept for the three rest rows
		if (
			!isRest(ref.kind) &&
			!rows.has(rowKey(ref)) &&
			rows.size >= DISK_APP_DAY_MAX - 3
		)
			to =
				ref.kind === "container" || ref.kind === "stack"
					? REST_ROWS.ended
					: ref.kind === "machine"
						? REST_ROWS.system
						: REST_ROWS.host;
		rows.add(rowKey(to));
		const at = `${day}\0${rowKey(to)}`;
		const sum = box.apps.get(at) ?? {
			box: id,
			day,
			...to,
			read: 0,
			write: 0,
		};
		sum.read = addBytes(sum.read, read);
		sum.write = addBytes(sum.write, write);
		box.apps.set(at, sum);
	}

	private noteRefused(id: string, box: Box, wall: number): void {
		const today = dayKey(wall, this.zone);
		if (box.refusedDay === today) return;
		box.refusedDay = today;
		this.deps.log(
			`disk use of ${id}: a reading says more was written than can be true; it was not counted`,
		);
	}

	private noteDebt(id: string, box: Box, wall: number): void {
		const debt = box.meter?.debt;
		if (!debt) return;
		const owed = Math.max(
			...Object.values(debt).flatMap((d) => [d.read, d.write]),
		);
		const today = dayKey(wall, this.zone);
		if (owed <= DEBT_LOG_BYTES || box.debtDay === today) return;
		box.debtDay = today;
		this.deps.log(
			`disk use of ${id}: the apps add up to ${Math.round(owed / 1e9)} GB more than the drives; the counting rule does not fit this kernel`,
		);
	}

	private noteDrives(id: string, box: Box, now: DiskCounters): void {
		const seen = now.disks
			.map((d) => `${d.name}:${d.seq}`)
			.sort()
			.join();
		const before = box.seen;
		box.seen = seen;
		if (before === null || before === seen) return;
		for (const listener of [...this.listeners]) {
			try {
				listener(id);
			} catch (error) {
				this.deps.onError("a new drive was not looked at", error);
			}
		}
	}

	// ---- writing ----

	/** Writes what is not written yet; a busy database is not waited for, and the sums are kept for the next time. */
	flush(): void {
		this.flushedAt = this.monotonic();
		const hooks = {
			// kept for the next flush
			onBusy: () => {},
			onError: (error: unknown) =>
				this.deps.onError("the disk use sums were not written", error),
		};
		const changes = this.changes();
		if (changes)
			writeWithoutWaiting(
				this.deps.db,
				() => {
					this.store.flush(changes, (day) => dayLength(day, this.zone));
					this.written();
				},
				hooks,
			);
		const clock = this.pruneClock.check(this.deps.clock(), this.monotonic());
		const first = !this.clockRead;
		this.clockRead = true;
		// a clock that is far ahead after a boot would take everything: no prune by the first reading of it, and none before
		// there was time to set it
		if (!clock || first) return;
		if (this.monotonic() - this.startedAt < FLUSH_EVERY_MS) return;
		const today = dayKey(clock.now, this.zone);
		writeWithoutWaiting(
			this.deps.db,
			() =>
				this.store.prune({
					apps: shiftDay(today, -DISK_APP_DAYS_KEPT),
					drives: shiftDay(today, -DISK_DRIVE_DAYS_KEPT),
					seenBefore: clock.now - DRIVE_UNSEEN_MS,
				}),
			hooks,
		);
	}

	private changes(): Changes | null {
		const dirty = [...this.state].filter(([, box]) => box.dirty);
		if (dirty.length === 0) return null;
		return {
			states: dirty.flatMap(([id, box]) =>
				box.meter
					? [
							{
								box: id,
								bootId: box.meter.bootId,
								uptimeMs: box.meter.uptimeMs,
								wallMs: box.meter.wallMs,
								state: {
									meter: box.meter,
									since: box.since,
									drives: box.drives,
								} satisfies Stored,
							},
						]
					: [],
			),
			apps: dirty.flatMap(([, box]) => [...box.apps.values()]),
			days: dirty.flatMap(([, box]) => [...box.days.values()]),
			drives: dirty.flatMap(([, box]) => [...box.own.values()]),
		};
	}

	/** After the changes are in the database. */
	private written(): void {
		for (const box of this.state.values()) {
			box.dirty = false;
			box.apps.clear();
			box.days.clear();
			box.own.clear();
			// read again when needed: days that are over do not stay in memory
			box.rows.clear();
		}
	}

	private box(id: string): Box {
		const found = this.state.get(id);
		if (found) return found;
		const row = this.store.state(id);
		const stored = row ? Stored.safeParse(row.state) : null;
		if (stored && !stored.success)
			this.deps.log(`disk use of ${id}: the stored counters are not readable`);
		const data = stored?.success ? stored.data : null;
		const box: Box = {
			meter: data?.meter ?? null,
			since: data?.since ?? null,
			drives: data?.drives ?? { bootId: "", ids: {}, earlier: [] },
			names: new Map(),
			namesAt: Number.NEGATIVE_INFINITY,
			namesFailedAt: null,
			drivesAt: this.monotonic(),
			drivesFailedAt: null,
			seen: null,
			busy: false,
			failing: false,
			debtDay: null,
			refusedDay: null,
			dirty: false,
			apps: new Map(),
			days: new Map(),
			own: new Map(),
			rows: new Map(),
		};
		this.state.set(id, box);
		return box;
	}

	// ---- what is asked of it (with what is not written yet) ----

	private driveRows(
		id: string,
		key: DriveKey,
		from: DiskDayKey,
	): Map<DiskDayKey, DaySum> {
		const out = new Map(
			this.store.days(id, key, from).map((row) => [row.day, row]),
		);
		for (const row of this.state.get(id)?.days.values() ?? []) {
			if (row.drive !== key || row.day < from) continue;
			const sum = out.get(row.day);
			if (!sum) out.set(row.day, { ...row });
			else {
				sum.read = addBytes(sum.read, row.read);
				sum.write = addBytes(sum.write, row.write);
				sum.coveredMs += row.coveredMs;
			}
		}
		for (const [day, row] of out)
			row.coveredMs = Math.min(row.coveredMs, dayLength(day, this.zone));
		return out;
	}

	driveDays(box: string, key: DriveKey, days: number): DriveDay[] {
		const list = daysUpTo(dayKey(this.deps.clock(), this.zone), days);
		const rows = this.driveRows(box, key, list[0] ?? "");
		return list.map((day) => {
			const row = rows.get(day);
			return { day, writtenBytes: row && row.coveredMs > 0 ? row.write : null };
		});
	}

	ownCount(
		box: string,
		key: DriveKey,
	): { bytes: number; countedSince: number | null } {
		const stored = this.store.drive(box, key);
		const open = this.state.get(box)?.own.get(key);
		return {
			bytes: addBytes(stored?.ownBytes ?? 0, open?.bytes ?? 0),
			countedSince: stored?.countedSince ?? open?.since ?? null,
		};
	}

	rate(
		box: string,
		key: DriveKey,
		days: number,
	): { fullDays: number; bytesPerDay: number | null } {
		const today = dayKey(this.deps.clock(), this.zone);
		const rows = this.driveRows(box, key, shiftDay(today, -days));
		const full = fullDays(
			[...rows.values()].filter((row) => row.day < today),
			this.zone,
		);
		const written = full.reduce((sum, row) => addBytes(sum, row.write), 0);
		return {
			fullDays: full.length,
			bytesPerDay: full.length ? Math.round(written / full.length) : null,
		};
	}

	onDisks(listener: (box: string) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** The apps of a box over the last `days` local days, today included, in no order. */
	appRows(id: string, days: number): CountedApp[] {
		const today = dayKey(this.deps.clock(), this.zone);
		const from = shiftDay(today, 1 - days);
		const out = new Map<string, CountedApp>();
		const open = [...(this.state.get(id)?.apps.values() ?? [])];
		for (const row of [...this.store.apps(id, from), ...open]) {
			if (row.day < from || row.day > today) continue;
			const sum = out.get(rowKey(row)) ?? {
				kind: row.kind,
				app: row.app,
				part: row.part,
				readBytes: 0,
				writtenBytes: 0,
			};
			sum.readBytes = addBytes(sum.readBytes, row.read);
			sum.writtenBytes = addBytes(sum.writtenBytes, row.write);
			out.set(rowKey(row), sum);
		}
		return [...out.values()];
	}

	/** The oldest day with written app rows of a box. */
	firstDay(id: string): DiskDayKey | null {
		return this.store.firstAppDay(id);
	}

	/**
	 * Since when a box is counted, when its last reading was (its last good answer), and whether nothing older than today is
	 * stored.
	 */
	counted(id: string): {
		since: number | null;
		lastAt: number | null;
		firstDayOnly: boolean;
	} {
		const box = this.box(id);
		const today = dayKey(this.deps.clock(), this.zone);
		return {
			since: box.since,
			lastAt: box.meter?.wallMs ?? null,
			firstDayOnly:
				!this.store.hasBefore(id, today) &&
				![...box.apps.values(), ...box.days.values()].some(
					(row) => row.day < today,
				),
		};
	}
}
