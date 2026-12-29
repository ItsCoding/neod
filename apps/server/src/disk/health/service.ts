import type { BoxConnection } from "@neo/host/box";
import {
	type AttentionItem,
	type BoxAway,
	BoxId,
	type BoxView,
	DRIVE_CHART_DAYS,
	DRIVE_REASON_TEXT,
	type Drive,
	type DriveBus,
	type DriveHealth,
	type DriveHealthList,
	type DriveHealthState,
	DriveHealthView,
	type DriveKey,
	type DriveList,
	DriveReading,
	type DriveReadingReason,
	DriveSummary,
	type DriveValues,
	estimateLife,
	formatSize,
	formatWritten,
	HELPER_OPS,
	type HelperArgs,
	type HelperResult,
	LIFE_COARSE_WEAR,
	LIFE_SHORT_CLEAR_DAYS,
	LIFE_SHORT_DAYS,
	type LifeEstimate,
	NeoError,
} from "@neo/shared";
import { and, eq, isNotNull } from "drizzle-orm";
import { bucketKeys, hostZone } from "../../backups/time.js";
import { mismatchRefusal } from "../../boxes/mismatch.js";
import type { Db } from "../../db/open.js";
import { diskCountState, diskDrive, diskDriveDay } from "../../db/schema.js";
import { type DriveCounts, driveKey } from "../../diskuse/contract.js";
import type { LocalHelper } from "../../hwcheck/target.js";
import { driveAttention } from "./attention.js";
import {
	badSectorsOf,
	type DriveBefore,
	type DriveJudgement,
	driveTotal,
	isHot,
	judgeDrive,
	unitOf,
} from "./rules.js";

// The drive health of every box (drive health 2 to 5): asks each drive through the root helper (of this box, or of a box through the
// agent), keeps the last good reading, judges it and answers the page and Home. The server passes the helper only the id of a drive
// that `disk.drives` listed; nothing of a request of the page reaches it but the box and the drive's key, which are looked up here.
// Serial numbers are only inside `disk_drive.drive_id`, which leaves this file only towards the helper.

/** The first round after neod starts, and between rounds. */
const FIRST_AFTER_MS = 3 * 60_000;
const EVERY_MS = 6 * 3_600_000;
/** "Check now" of one drive. */
const CHECK_AGAIN_MS = 60_000;
/** A USB drive that did not answer this often is left alone until the drives of its box change. */
const USB_TIMEOUTS = 2;
/** A box that reconnects is not asked again about a drive it answered for within this long. */
const RECONNECT_QUIET_MS = 3_600_000;
const DAY_MS = 86_400_000;

const ASLEEP_TEXT = "The drive is asleep. neod does not wake it.";
const NOT_READ_TEXT = "neod has not read the health of this drive yet.";
const UNSHOWABLE_TEXT = "neod cannot show the health of this drive.";
const UNREADABLE_ANSWER = "The box gave an answer neod cannot read";
export const SHORT_LIFE_TEXT =
	"At this rate this drive lasts less than a year. Keep your backups current and plan a new drive.";
const PAST_FIGURE_TEXT =
	"This drive is past the maker's figure. Keep your backups current and plan a new drive.";
const CHECKED_JUST_NOW = "This drive was just checked. Try again in a minute";
const USB_GIVEN_UP =
	"The USB adapter did not answer twice. Unplug the drive and plug it in again";

/** The boxes as this service sees them (the `BoxService` fits). */
export interface HealthBoxes {
	list(): Array<Pick<BoxView, "id" | "name" | "color" | "link" | "update">>;
	connection(id: string): Pick<BoxConnection, "call">;
	onChange(callback: () => void): () => void;
}

export interface DriveHealthDeps {
	db: Db;
	local: LocalHelper;
	boxes?: HealthBoxes;
	/** What neod counted itself (the counting of disk use). */
	counts: DriveCounts;
	clock: () => number;
	/** For "once a minute" (tests). */
	monotonic?: () => number;
	zone?: () => string;
	/** This server's name where there are no boxes. */
	serverName: () => string;
	firstAfterMs?: number;
	everyMs?: number;
	onError: (what: string, error: unknown) => void;
}

interface Place {
	id: BoxId;
	name: string;
	color: BoxView["color"] | null;
	/** Null: it answers. */
	why: BoxAway["why"] | null;
	update: BoxView["update"];
}

/** The last time a drive was asked, since neod started. */
interface Attempt {
	state: DriveHealthState;
	reason: DriveReadingReason | null;
	at: number;
}

interface Stored {
	reading: DriveReading;
	/** The reading before this one was too warm, too. */
	previousHot: boolean;
	/** neod's own count when the drive was read: what its total of that moment is compared with. */
	own: number;
}

type Row = typeof diskDrive.$inferSelect;

interface Judged {
	view: DriveHealthView;
	judgement: DriveJudgement | null;
}

/**
 * The message of a failed query of drizzle holds the values of the query, and `drive_id` may hold a serial number: only the cause
 * goes to the log.
 */
const withoutValues = (error: unknown): unknown =>
	error instanceof Error && error.message.startsWith("Failed query")
		? (error.cause ?? new Error("A query of the database failed"))
		: error;

const storedOf = (column: unknown): Stored | null => {
	const json = column as {
		reading?: unknown;
		previousHot?: unknown;
		own?: unknown;
	} | null;
	const reading = DriveReading.safeParse(json?.reading);
	return reading.success
		? {
				reading: reading.data,
				previousHot: json?.previousHot === true,
				own: typeof json?.own === "number" ? json.own : 0,
			}
		: null;
};

const BUS_WORDS: Record<DriveBus, string> = {
	sata: "SATA",
	nvme: "NVMe",
	usb: "USB",
	mmc: "SD card",
	virtio: "Virtual",
	other: "",
};

/** "NVMe SSD 1 TB": what kind of drive and how large, from nothing the drive says about itself. */
export function driveTitleOf(
	bus: DriveBus,
	rotational: boolean | null,
	sizeBytes: number,
): string {
	const solid = bus === "nvme" || rotational === false;
	const kind = bus === "mmc" ? "" : solid ? "SSD" : "disk";
	const words = [BUS_WORDS[bus], kind].filter(Boolean).join(" ");
	return `${words.charAt(0).toUpperCase()}${words.slice(1)} ${formatSize(sizeBytes)}`;
}

const baseName = (path: string): string => path.replace(/^\/dev\//, "");

/** A drive of `disk.drives` without serial number, UUIDs, labels and mount points. */
export function summaryOf(drive: Drive, rotational: boolean | null) {
	return DriveSummary.parse({
		device: baseName(drive.path),
		title: driveTitleOf(drive.bus, rotational, drive.sizeBytes),
		bus: drive.bus,
		sizeBytes: drive.sizeBytes,
		removable: drive.removable,
		unused: drive.use.length === 0,
		// the helper's reason may name a mount point
		lockedReason:
			drive.lockedReason === null
				? null
				: drive.lockedReason
						.replace(/ mounted at .*$/s, " mounted")
						.slice(0, 128),
		parts: drive.partitions.map((p) => ({
			name: baseName(p.path),
			fsType: p.fsType,
			sizeBytes: p.sizeBytes,
			usedBytes: p.usedBytes,
		})),
	});
}

/** The warning "lasts less than a year" after this estimate (`was`: whether it is up now). */
export function shortLifeAfter(was: boolean, estimate: LifeEstimate): boolean {
	if (estimate.kind === "past") return true;
	if (estimate.days !== null)
		return was
			? estimate.days <= LIFE_SHORT_CLEAR_DAYS
			: estimate.days < LIFE_SHORT_DAYS;
	// too few days counted says nothing about the drive; every other missing number takes the warning down
	return was && estimate.kind === "not-yet";
}

export class DriveHealthService {
	private readonly attempts = new Map<string, Attempt>();
	private readonly timeouts = new Map<string, number>();
	private readonly checkedNow = new Map<string, number>();
	private readonly running = new Map<string, Promise<Error | null>>();
	/** One call to the helper of a box at a time, and one round of a box at a time. */
	private readonly turns = new Map<string, Promise<unknown>>();
	private readonly rounds = new Map<string, Promise<void>>();
	private readonly answeredAt = new Map<string, number>();
	/** The drives already logged as not showable: the page asks every minute. */
	private readonly unshown = new Set<string>();
	private readonly online = new Set<string>();
	private off: Array<() => void> = [];
	private first: ReturnType<typeof setTimeout> | null = null;
	private every: ReturnType<typeof setInterval> | null = null;
	/** The first round of this box was run: before it, a change of its drives starts nothing. */
	private ready = false;
	private stopped = false;

	constructor(private readonly d: DriveHealthDeps) {}

	// ---- when ----

	start(): void {
		this.stopped = false;
		this.off = [this.d.counts.onDisks((box) => this.disksChanged(box))];
		if (this.d.boxes) {
			this.off.push(this.d.boxes.onChange(() => this.boxesChanged()));
			this.boxesChanged();
		}
		this.first = setTimeout(() => {
			this.ready = true;
			void this.refreshAll();
			this.every = setInterval(
				() => void this.refreshAll(),
				this.d.everyMs ?? EVERY_MS,
			);
			this.every.unref?.();
		}, this.d.firstAfterMs ?? FIRST_AFTER_MS);
		this.first.unref?.();
	}

	stop(): void {
		this.stopped = true;
		for (const off of this.off) off();
		this.off = [];
		if (this.first) clearTimeout(this.first);
		if (this.every) clearInterval(this.every);
		this.first = this.every = null;
	}

	async refreshAll(): Promise<void> {
		await Promise.all(this.places().map((p) => this.refresh(p.id, "all")));
	}

	private disksChanged(box: string): void {
		// a drive may have been plugged in again: the ones given up on get another try
		for (const [id, times] of this.timeouts) {
			if (!id.startsWith(`${box}/`)) continue;
			this.timeouts.delete(id);
			if (times >= USB_TIMEOUTS) this.attempts.delete(id);
		}
		const id = BoxId.safeParse(box);
		if (id.success && (this.ready || id.data !== "local"))
			void this.refresh(id.data, "new");
	}

	private boxesChanged(): void {
		const seen = new Set<string>();
		for (const box of this.d.boxes?.list() ?? []) {
			if (box.id === "local" || box.link !== "online") continue;
			seen.add(box.id);
			if (this.online.has(box.id)) continue;
			this.online.add(box.id);
			// a link that goes up and down must not ask every drive each time
			void this.refresh(box.id, "due");
		}
		for (const id of this.online) if (!seen.has(id)) this.online.delete(id);
	}

	private report(error: unknown): void {
		this.d.onError("the drive health", withoutValues(error));
	}

	/**
	 * Lists the drives of a box again and asks them (`new`: only the ones not asked since neod started; `due`: the ones not
	 * asked within the last hour).
	 */
	refresh(box: BoxId, which: "all" | "new" | "due"): Promise<void> {
		const next = (this.rounds.get(box) ?? Promise.resolve())
			.then(() => this.round(box, which))
			.catch((error) => this.report(error));
		this.rounds.set(box, next);
		return next;
	}

	private answers(box: BoxId): boolean {
		return this.places().some((p) => p.id === box && p.why === null);
	}

	private async round(box: BoxId, which: "all" | "new" | "due"): Promise<void> {
		if (this.stopped || !this.answers(box)) return;
		const list = await this.drivesOf(box);
		// the box may have been removed while it was asked
		if (this.stopped || !this.places().some((p) => p.id === box)) return;
		this.answeredAt.set(box, this.d.clock());
		const present = new Map(
			list.drives.map((drive) => [driveKey(box, drive.id), drive]),
		);
		for (const [key, drive] of present) this.saveDrive(box, key, drive);
		this.forgetGone(box, present);
		for (const [key, drive] of present) {
			if (this.stopped) return;
			const id = `${box}/${key}`;
			const last = this.attempts.get(id);
			if (which === "new" && last) continue;
			// without the tool nothing was asked of the drive: the box may have got it meanwhile
			if (
				which === "due" &&
				last &&
				last.state !== "no-tool" &&
				Math.abs(this.d.clock() - last.at) < RECONNECT_QUIET_MS
			)
				continue;
			if ((this.timeouts.get(id) ?? 0) >= USB_TIMEOUTS) continue;
			await this.ask(box, key, drive.id, drive.bus);
		}
	}

	// ---- the helpers ----

	private async drivesOf(box: BoxId): Promise<DriveList> {
		return box === "local"
			? this.d.local.call("disk.drives", {})
			: this.boxCall(box, "disk.drives", {});
	}

	private async boxCall<O extends "disk.drives" | "drive.health">(
		box: BoxId,
		op: O,
		args: HelperArgs<O>,
	): Promise<HelperResult<O>> {
		const boxes = this.d.boxes;
		if (!boxes) throw new NeoError("NOT_FOUND", "There is no such box");
		const answer = await boxes
			.connection(box)
			.call(
				"helper.call",
				{ op, args },
				{ signal: AbortSignal.timeout(HELPER_OPS[op].timeoutMs ?? 30_000) },
			);
		// what comes back from the box is checked like anything else that comes from it
		const parsed = HELPER_OPS[op].result.safeParse(answer);
		if (!parsed.success) throw new NeoError("UNAVAILABLE", UNREADABLE_ANSWER);
		return parsed.data as HelperResult<O>;
	}

	/**
	 * Asks one drive; a second ask of a drive that is being asked waits for the same answer. Answers what the call to a box
	 * failed with, else null.
	 */
	private ask(
		box: BoxId,
		key: DriveKey,
		driveId: string,
		bus: DriveBus,
	): Promise<Error | null> {
		const id = `${box}/${key}`;
		const running = this.running.get(id);
		if (running) return running;
		const next = (this.turns.get(box) ?? Promise.resolve())
			.then(() => this.askNow(box, key, driveId, bus))
			.catch((error) => {
				this.report(error);
				return null;
			})
			.finally(() => this.running.delete(id));
		this.turns.set(box, next);
		this.running.set(id, next);
		return next;
	}

	private async askNow(
		box: BoxId,
		key: DriveKey,
		driveId: string,
		bus: DriveBus,
	): Promise<Error | null> {
		if (this.stopped) return null;
		const id = `${box}/${key}`;
		let reading: DriveReading;
		try {
			reading =
				box === "local"
					? await this.d.local.call("drive.health", { driveId })
					: await this.boxCall(box, "drive.health", { driveId });
		} catch (error) {
			// somebody else is reading it right now: nothing is known from this
			if (error instanceof NeoError && error.code === "CONFLICT") return null;
			this.report(error);
			// a box that did not answer says nothing about its drive
			if (box !== "local")
				return error instanceof Error ? error : new Error(String(error));
			this.attempts.set(id, {
				state: "failed",
				reason: "error",
				at: this.d.clock(),
			});
			return null;
		}
		// neod is closing: the database may be gone
		if (this.stopped) return null;
		const now = this.d.clock();
		this.answeredAt.set(box, now);
		let attempt: Attempt = {
			state: reading.state,
			reason: reading.reason,
			at: now,
		};
		if (bus === "usb" && reading.reason === "timeout") {
			const times = (this.timeouts.get(id) ?? 0) + 1;
			this.timeouts.set(id, times);
			if (times >= USB_TIMEOUTS)
				attempt = { state: "unsupported", reason: "usb-adapter", at: now };
		} else this.timeouts.delete(id);
		this.attempts.set(id, attempt);
		if (reading.state === "ok") this.saveReading(box, key, reading, now);
		return null;
	}

	// ---- the database ----

	private where(box: string, key: string) {
		return and(eq(diskDrive.box, box), eq(diskDrive.drive, key));
	}

	private row(box: string, key: string): Row | undefined {
		return this.d.db.select().from(diskDrive).where(this.where(box, key)).get();
	}

	/** The drives of a box that were there at its last answer. */
	private rows(box: string): Row[] {
		return this.d.db
			.select()
			.from(diskDrive)
			.where(and(eq(diskDrive.box, box), isNotNull(diskDrive.summary)))
			.all();
	}

	private saveDrive(box: string, key: DriveKey, drive: Drive): void {
		const stored = storedOf(this.row(box, key)?.reading ?? null);
		const summary = summaryOf(drive, stored?.reading.rotational ?? null);
		const set = {
			driveId: drive.id,
			title: summary.title,
			bus: summary.bus,
			size: summary.sizeBytes,
			summary,
			seenAt: this.d.clock(),
		};
		this.d.db
			.insert(diskDrive)
			.values({ box, drive: key, ...set })
			.onConflictDoUpdate({ target: [diskDrive.box, diskDrive.drive], set })
			.run();
	}

	private forgetGone(box: string, present: ReadonlyMap<string, unknown>): void {
		for (const row of this.rows(box)) {
			if (present.has(row.drive)) continue;
			this.d.db
				.update(diskDrive)
				.set({ summary: null })
				.where(this.where(box, row.drive))
				.run();
			const id = `${box}/${row.drive}`;
			this.attempts.delete(id);
			this.timeouts.delete(id);
			this.checkedNow.delete(id);
		}
	}

	private saveReading(
		box: string,
		key: DriveKey,
		reading: DriveReading,
		now: number,
	): void {
		const row = this.row(box, key);
		const summary = DriveSummary.safeParse(row?.summary);
		if (!row || !summary.success) return;
		const before = storedOf(row.reading);
		const title = driveTitleOf(
			summary.data.bus,
			reading.rotational,
			summary.data.sizeBytes,
		);
		const stored: Stored = {
			reading,
			previousHot: before !== null && isHot(before.reading),
			own: this.d.counts.ownCount(box, key).bytes,
		};
		this.d.db
			.update(diskDrive)
			.set({
				title,
				summary: { ...summary.data, title },
				reading: stored,
				readAt: now,
				...this.unitAfter(row, box, key, reading),
			})
			.where(this.where(box, key))
			.run();
		const counts = {
			badSectors: badSectorsOf(reading),
			crcErrors: reading.crcErrors,
		};
		const day = bucketKeys(now, (this.d.zone ?? hostZone)()).day;
		this.d.db
			.insert(diskDriveDay)
			.values({ box, drive: key, day, ...counts })
			.onConflictDoUpdate({
				target: [diskDriveDay.box, diskDriveDay.drive, diskDriveDay.day],
				set: counts,
			})
			.run();
	}

	/** The columns of the search for the unit of attribute 241 after a reading (2.6). */
	private unitAfter(
		row: Row,
		box: string,
		key: DriveKey,
		reading: DriveReading,
	) {
		const raw = reading.written?.raw ?? null;
		const own = this.d.counts.ownCount(box, key);
		if (row.unitBytes !== null || raw === null || own.countedSince === null)
			return {};
		const next = unitOf(
			row.anchorRaw === null || row.anchorOwn === null
				? null
				: { raw: row.anchorRaw, own: row.anchorOwn },
			{ raw, own: own.bytes },
		);
		return {
			unitBytes: next.unit,
			anchorRaw: next.anchor?.raw ?? null,
			anchorOwn: next.anchor?.own ?? null,
		};
	}

	/**
	 * The bad sectors and cable errors of a week before the last reading (the oldest known while there is less than a week). From
	 * the reading and not from now: a warning must not end because a drive sleeps or its box is away.
	 */
	private weekAgo(
		box: string,
		key: string,
		readAt: number,
	): Omit<DriveBefore, "hot"> {
		const zone = (this.d.zone ?? hostZone)();
		const cutoff = bucketKeys(readAt - 7 * DAY_MS, zone).day;
		const rows = this.d.db
			.select({
				day: diskDriveDay.day,
				badSectors: diskDriveDay.badSectors,
				crcErrors: diskDriveDay.crcErrors,
			})
			.from(diskDriveDay)
			.where(and(eq(diskDriveDay.box, box), eq(diskDriveDay.drive, key)))
			.orderBy(diskDriveDay.day)
			.all();
		const pick = (field: "badSectors" | "crcErrors"): number | null => {
			const known = rows.filter((r) => r[field] !== null);
			const old = known.filter((r) => r.day <= cutoff).at(-1) ?? known[0];
			return old?.[field] ?? null;
		};
		return { badSectors: pick("badSectors"), crcErrors: pick("crcErrors") };
	}

	// ---- what the page and Home see ----

	/** This box first. */
	private places(): Place[] {
		const boxes = this.d.boxes?.list() ?? [];
		const local = boxes.find((b) => b.id === "local");
		return [
			{
				id: "local",
				name: local?.name ?? this.d.serverName(),
				color: local?.color ?? null,
				why: null,
				update: undefined,
			},
			...boxes
				.filter((b) => b.id !== "local")
				.map((b): Place => {
					const why =
						b.link === "online"
							? null
							: b.link === "mismatch"
								? b.update?.step === "failed"
									? "old"
									: "updating"
								: "offline";
					return {
						id: b.id,
						name: b.name,
						color: b.color,
						why,
						update: b.update,
					};
				}),
		];
	}

	/** The last good answer of a box, also after a restart of neod. */
	private lastAnswer(box: string): number | null {
		const counted = this.d.db
			.select({ at: diskCountState.wallMs })
			.from(diskCountState)
			.where(eq(diskCountState.box, box))
			.get()?.at;
		const known = [
			this.answeredAt.get(box),
			counted,
			...this.rows(box).map((r) => r.readAt),
		].filter(
			(n): n is number =>
				typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
		);
		return known.length === 0 ? null : Math.max(...known);
	}

	private judged(place: Place, row: Row): Judged | null {
		const summary = DriveSummary.safeParse(row.summary);
		if (!summary.success) return null;
		const box = place.id;
		const key = row.drive;
		const stored = storedOf(row.reading);
		const reading = stored?.reading ?? null;
		const own = this.d.counts.ownCount(box, key);
		const rate = this.d.counts.rate(box, key, DRIVE_CHART_DAYS);
		const bytesPerDay =
			rate.bytesPerDay === null ? null : Math.round(rate.bytesPerDay);
		const total = reading ? driveTotal(reading.written, row.unitBytes) : null;
		// a total below what neod had counted itself when the drive was read is not the drive's total
		const totalBytes =
			total !== null && stored && total < stored.own ? null : total;
		const judgement = stored
			? judgeDrive(stored.reading, {
					...this.weekAgo(box, key, row.readAt ?? this.d.clock()),
					hot: stored.previousHot,
				})
			: null;
		const estimate = estimateLife({
			failing: judgement?.health === "failing",
			hasHealth: reading !== null,
			rotational: reading?.rotational ?? null,
			fullDays: rate.fullDays,
			bytesPerDay,
			wearPercent: reading?.wearPercent ?? null,
			totalBytes,
			ratingTb: row.ratingTb,
		});
		const shortLife = shortLifeAfter(row.shortLife, estimate);
		if (shortLife !== row.shortLife)
			try {
				this.d.db
					.update(diskDrive)
					.set({ shortLife })
					.where(this.where(box, key))
					.run();
			} catch (error) {
				this.report(error);
			}

		const attempt = this.attempts.get(`${box}/${key}`);
		let health: DriveHealth;
		let text: string;
		if (judgement && judgement.health !== "healthy") {
			({ health, text } = judgement);
		} else if (attempt?.state === "asleep") {
			health = "asleep";
			text = ASLEEP_TEXT;
		} else if (attempt && attempt.state !== "ok") {
			health = "nodata";
			text =
				attempt.state === "no-tool"
					? box === "local"
						? "The tool that reads drive health is not installed. Run the neod installer again."
						: `The tool that reads drive health is not installed on ${place.name}.`
					: DRIVE_REASON_TEXT[attempt.reason ?? "error"];
		} else if (judgement) {
			({ health, text } = judgement);
		} else {
			health = "nodata";
			text = NOT_READ_TEXT;
		}
		if (shortLife && health !== "warning" && health !== "failing") {
			health = "warning";
			text = estimate.kind === "past" ? PAST_FIGURE_TEXT : SHORT_LIFE_TEXT;
		}

		let facts: DriveHealthView["facts"] = null;
		if (reading) {
			const { values: _values, ...rest } = reading;
			facts = rest;
		}
		const view: DriveHealthView = {
			...summary.data,
			box,
			key,
			health,
			text,
			shortLife,
			state: attempt?.state ?? null,
			reason: attempt?.reason ?? null,
			checkedAt: attempt?.at ?? null,
			readAt: row.readAt,
			facts,
			totalBytes,
			ownBytes: own.bytes,
			countedSince: own.countedSince,
			days: this.d.counts
				.driveDays(box, key, DRIVE_CHART_DAYS)
				.slice(-DRIVE_CHART_DAYS),
			bytesPerDay,
			fullDays: Math.min(DRIVE_CHART_DAYS, rate.fullDays),
			ratingTb: row.ratingTb,
			estimate,
		};
		return { view, judgement };
	}

	/**
	 * A drive as it can be shown. What one box sent, or one stored row holds, must not take the whole list off the page: a drive
	 * that does not fit the page's shape has no health data.
	 */
	private shown(place: Place, row: Row): Judged | null {
		try {
			const judged = this.judged(place, row);
			if (!judged) return null;
			DriveHealthView.parse(judged.view);
			return judged;
		} catch (error) {
			const id = `${place.id}/${row.drive}`;
			if (!this.unshown.has(id)) {
				this.unshown.add(id);
				this.report(error);
			}
			return this.unshowable(place, row);
		}
	}

	private unshowable(place: Place, row: Row): Judged | null {
		const summary = DriveSummary.safeParse(row.summary);
		const view = DriveHealthView.safeParse({
			...summary.data,
			box: place.id,
			key: row.drive,
			health: "nodata",
			text: UNSHOWABLE_TEXT,
			shortLife: false,
			state: null,
			reason: null,
			checkedAt: null,
			readAt: null,
			facts: null,
			totalBytes: null,
			ownBytes: 0,
			countedSince: null,
			days: [],
			bytesPerDay: null,
			fullDays: 0,
			ratingTb: null,
			estimate: estimateLife({
				failing: false,
				hasHealth: false,
				rotational: null,
				fullDays: 0,
				bytesPerDay: null,
				wearPercent: null,
				totalBytes: null,
				ratingTb: null,
			}),
		});
		return view.success ? { view: view.data, judgement: null } : null;
	}

	private judgedOf(place: Place): Judged[] {
		return this.rows(place.id)
			.map((row) => this.shown(place, row))
			.filter((j) => j !== null)
			.sort((a, b) => a.view.device.localeCompare(b.view.device));
	}

	list(): DriveHealthList {
		const all = this.places().map((place) => ({
			place,
			drives: this.judgedOf(place).map((j) => j.view),
		}));
		return {
			boxes: all.map(({ place, drives }) => ({
				box: place.id,
				name: place.name.slice(0, 253),
				color: place.color,
				away:
					place.why === null
						? null
						: { why: place.why, lastAt: this.lastAnswer(place.id) },
				noTool: drives.some((d) => d.state === "no-tool"),
			})),
			drives: all.flatMap((a) => a.drives),
			at: this.d.clock(),
		};
	}

	/** A drive the page named: the box must be there and the drive at its last answer. */
	private find(box: BoxId, key: DriveKey) {
		const place = this.places().find((p) => p.id === box);
		const row = place ? this.row(box, key) : undefined;
		if (!place || !row || row.summary === null)
			throw new NeoError("NOT_FOUND", "That drive is not there any more");
		return { place, row };
	}

	private viewOf(box: BoxId, key: DriveKey): DriveHealthView {
		const { place, row } = this.find(box, key);
		const judged = this.shown(place, row);
		if (!judged)
			throw new NeoError("NOT_FOUND", "That drive is not there any more");
		return judged.view;
	}

	/** "All values from the drive", of the last good reading. */
	values(box: BoxId, key: DriveKey): DriveValues {
		const { row } = this.find(box, key);
		const stored = storedOf(row.reading);
		return stored
			? { at: row.readAt, values: stored.reading.values }
			: { at: null, values: [] };
	}

	/** "Check now". */
	async check(box: BoxId, key: DriveKey): Promise<DriveHealthView> {
		const { place, row } = this.find(box, key);
		if (place.why !== null)
			throw new NeoError(
				"UNAVAILABLE",
				place.why === "offline"
					? `${place.name} is offline`
					: mismatchRefusal(place),
			);
		const id = `${box}/${key}`;
		if ((this.timeouts.get(id) ?? 0) >= USB_TIMEOUTS)
			throw new NeoError("CONFLICT", USB_GIVEN_UP);
		const now = (this.d.monotonic ?? (() => performance.now()))();
		const last = this.checkedNow.get(id);
		if (last !== undefined && now - last < CHECK_AGAIN_MS)
			throw new NeoError("CONFLICT", CHECKED_JUST_NOW);
		this.checkedNow.set(id, now);
		const failed = await this.ask(box, key, row.driveId, row.bus as DriveBus);
		if (failed === null) return this.viewOf(box, key);
		// what the box said is passed on; a call that got no answer (a lost link, a timeout) says so
		if (failed instanceof NeoError && failed.code !== "UNAVAILABLE")
			throw failed;
		// it did answer, with something this server cannot use
		throw new NeoError(
			"UNAVAILABLE",
			failed.message === UNREADABLE_ANSWER
				? `${place.name} gave an answer neod cannot read`
				: `${place.name} did not answer. Try again in a minute`,
		);
	}

	/** The maker's rating the owner typed in; null takes it away. */
	setRating(
		box: BoxId,
		key: DriveKey,
		ratingTb: number | null,
	): DriveHealthView {
		const before = this.viewOf(box, key);
		if (ratingTb !== null) {
			const written = Math.max(before.totalBytes ?? 0, before.ownBytes);
			if (ratingTb * 1e12 <= written)
				throw new NeoError(
					"INVALID",
					`The rating must be more than what was already written (${formatWritten(written)})`,
				);
		}
		// Another figure starts over: a warning the old one raised must not stay while there is no time to give. Where the
		// drive's wear says enough, a typed rating is not the source, and a warning that stands is the wear's.
		const fromWear = (before.facts?.wearPercent ?? 0) >= LIFE_COARSE_WEAR;
		this.d.db
			.update(diskDrive)
			.set(
				ratingTb === before.ratingTb || fromWear
					? { ratingTb }
					: { ratingTb, shortLife: false },
			)
			.where(this.where(box, key))
			.run();
		return this.viewOf(box, key);
	}

	/** Home's items: one per drive, the first of failing, warning, lasts less than a year. */
	attention(): AttentionItem[] {
		return this.places().flatMap((place) =>
			this.judgedOf(place).flatMap((j) =>
				driveAttention({
					view: j.view,
					judgement: j.judgement,
					boxName: place.name,
					away: place.why !== null,
				}),
			),
		);
	}
}
