import { z } from "zod";
import { formatWritten } from "./bytes.js";
import { BoxColor } from "./colors.js";
import { BoxAway, DiskDayKey, DriveKey } from "./disk-use.js";
import {
	Drive,
	DriveBus,
	DriveId,
	DriveList,
	DRIVES_MAX,
} from "./drives.js";
import { BoxId } from "./ids.js";

// The health of a drive (Disk > Drives). The root helper's `drive.health` asks the drive with smartctl and answers a `DriveReading`:
// a fixed list of fields, never the serial number, the WWN or the firmware. The same schema checks what a box answers. The server
// judges it, keeps it and answers the page with `DriveHealthList`; how long a drive lasts is `estimateLife`, in words the page shows.

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** A one-byte figure of a drive (a percentage may be over 100). */
const Byte = z.number().int().min(0).max(255);

/** At most this many raw values per reading. */
export const DRIVE_VALUES_MAX = 64;

// ---- the reading ----

/** `asleep`: a hard disk that was not woken. `unsupported`: see the reason. `no-tool`: smartmontools is missing. */
export const DriveHealthState = z.enum([
	"ok",
	"asleep",
	"unsupported",
	"no-tool",
	"failed",
]);
export type DriveHealthState = z.infer<typeof DriveHealthState>;

/** Why there is no reading. A fixed code: nothing a tool printed reaches the page. */
export const DriveReadingReason = z.enum([
	"virtual",
	"usb-adapter",
	"no-smart",
	"smart-off",
	"timeout",
	"error",
]);
export type DriveReadingReason = z.infer<typeof DriveReadingReason>;

export const DRIVE_REASON_TEXT: Record<DriveReadingReason, string> = {
	virtual: "This is a virtual disk. It has no health data.",
	"usb-adapter": "The USB adapter does not pass on health data.",
	"no-smart": "This drive does not report its health.",
	"smart-off": "Health reporting is switched off on this drive.",
	timeout: "The drive did not answer in time.",
	error: "The health of this drive could not be read.",
};

/** A raw value of the drive's own table ("All values from the drive"). */
export const DriveValue = z.strictObject({
	name: z.string().min(1).max(64),
	value: z.string().max(64),
});
export type DriveValue = z.infer<typeof DriveValue>;

export const DriveReading = z.strictObject({
	/** When the helper asked (epoch ms). */
	at: Count,
	state: DriveHealthState,
	/** Set for `unsupported` and `failed`. */
	reason: DriveReadingReason.nullable(),
	/** A hard disk (it turns). */
	rotational: z.boolean().nullable(),
	/** The drive's own overall verdict. */
	passed: z.boolean().nullable(),
	/** Percent used of what the maker expects; null when the drive does not say. */
	wearPercent: Byte.nullable(),
	/**
	 * What the drive says was written to it since it was made, both as it says it: `bytes` where the unit is defined (NVMe data
	 * units, the device statistics' sectors), `raw` the attribute 241 or 246, whose unit differs by maker (the server finds it).
	 * One drive may give both, and `bytes` of the device statistics may be a counter that wrapped. Null: it gives neither.
	 */
	written: z
		.strictObject({ bytes: Count.nullable(), raw: Count.nullable() })
		.nullable(),
	temperatureC: z.number().int().min(-100).max(250).nullable(),
	powerOnHours: Count.nullable(),
	powerCycles: Count.nullable(),
	/** ATA attributes 5, 197, 198 (raw). */
	reallocated: Count.nullable(),
	pending: Count.nullable(),
	uncorrectable: Count.nullable(),
	/** ATA attribute 187: reads that failed for good, counted as errors and not as sectors. It never goes down. */
	reportedUncorrectable: Count.nullable(),
	/** ATA attribute 199: errors of the cable or connection. */
	crcErrors: Count.nullable(),
	/** NVMe `media_errors`. */
	mediaErrors: Count.nullable(),
	/** NVMe `critical_warning`, a bit field. */
	criticalWarning: Byte.nullable(),
	/** NVMe available spare and its threshold, in percent. */
	sparePercent: Byte.nullable(),
	spareLimit: Byte.nullable(),
	/**
	 * An ATA attribute the drive itself marks as pre-failure is below its threshold now. Other attributes, and ones that were below
	 * it once, are no sign of a failing drive (a warm drive's airflow value is one). False when none or not known.
	 */
	failedNow: z.boolean(),
	/** The last self-test in the drive's log. `never`: the log is empty. Null: there is no log, or it could not be read. */
	selfTest: z
		.union([
			z.literal("never"),
			z.strictObject({
				passed: z.boolean(),
				/** `powerOnHours` of the drive when it ran. */
				atHours: Count.nullable(),
			}),
		])
		.nullable(),
	values: z.array(DriveValue).max(DRIVE_VALUES_MAX),
});
export type DriveReading = z.infer<typeof DriveReading>;

/** `drive.health` takes the id of `disk.drives` and nothing else. */
export const DriveHealthArgs = z.strictObject({ driveId: DriveId });
export type DriveHealthArgs = z.infer<typeof DriveHealthArgs>;

// ---- the estimate ----

export const LIFE_MIN_FULL_DAYS = 7;
export const LIFE_IDLE_BYTES_PER_DAY = 50_000_000;
/** Below this wear a result shorter than `LIFE_COARSE_DAYS` is not shown: the figure is a whole percent and too coarse. */
export const LIFE_COARSE_WEAR = 5;
export const LIFE_COARSE_DAYS = 730;
/** The warning "lasts less than a year" starts below the first and ends above the second, so that it does not flap. */
export const LIFE_SHORT_DAYS = 365;
export const LIFE_SHORT_CLEAR_DAYS = 400;
/** The largest rating the owner may type in, in TB. */
export const DRIVE_RATING_MAX_TB = 100_000;

export const LifeEstimateKind = z.enum([
	"failing",
	"no-health",
	"hard-disk",
	// more wear or more written than the maker's figure: there is no time to give
	"past",
	"not-yet",
	"idle",
	"wear",
	"coarse",
	"rating",
	"low-wear",
	"no-wear",
	"nothing",
]);
export type LifeEstimateKind = z.infer<typeof LifeEstimateKind>;

export const LifeEstimate = z.strictObject({
	kind: LifeEstimateKind,
	/** Days left at this rate; a number only for `wear` and `rating`. */
	days: z.number().min(0).nullable(),
	/** The sentence under the tiles: what the number is based on, or why there is none. */
	basis: z.string().max(300),
	/** "Type in the maker's rating" is offered. */
	ask: z.boolean(),
});
export type LifeEstimate = z.infer<typeof LifeEstimate>;

export interface LifeInput {
	failing: boolean;
	/** There is a reading of the drive's health (an earlier one of a sleeping drive counts). */
	hasHealth: boolean;
	rotational: boolean | null;
	/** Full days counted among the last 30 before today. */
	fullDays: number;
	/** The average written over those days; null without one. */
	bytesPerDay: number | null;
	wearPercent: number | null;
	/** The drive's total written, in bytes, when its unit is known. */
	totalBytes: number | null;
	ratingTb: number | null;
}

const days = (n: number): string => (n === 1 ? "1 day" : `${n} days`);

/** "the last 30 days (about 200 GB a day)" */
function rateWords(fullDays: number, bytesPerDay: number): string {
	// whole GB from 10 GB on
	const rounded =
		bytesPerDay >= 10e9 ? Math.round(bytesPerDay / 1e9) * 1e9 : bytesPerDay;
	const size = formatWritten(rounded);
	const about = size.startsWith("under") ? size : `about ${size}`;
	return `the last ${days(fullDays)} (${about} a day)`;
}

/** How long a drive lasts at the rate it is written to, or why neod does not say. The first rule that fits answers. */
export function estimateLife(input: LifeInput): LifeEstimate {
	const { fullDays, wearPercent, totalBytes, ratingTb } = input;
	const rate = input.bytesPerDay ?? 0;
	const none = (
		kind: LifeEstimateKind,
		basis: string,
		ask = false,
	): LifeEstimate => ({ kind, days: null, basis, ask });

	if (input.failing)
		return none("failing", "A failing drive can stop at any time.");
	if (!input.hasHealth)
		return none(
			"no-health",
			"Without health data neod cannot say how long this drive lasts.",
		);
	if (input.rotational === true)
		return none("hard-disk", "A hard disk does not wear out from writing.");
	if (wearPercent !== null && wearPercent >= 100)
		return none(
			"past",
			`This drive says ${wearPercent} % of its expected life is used. It is past the maker's figure.`,
		);
	// a wear figure below `LIFE_COARSE_WEAR` is too coarse to say that a passed rating is wrong
	if (
		ratingTb !== null &&
		totalBytes !== null &&
		totalBytes >= ratingTb * 1e12 &&
		!(wearPercent !== null && wearPercent >= LIFE_COARSE_WEAR)
	)
		return none(
			"past",
			`More was written to this drive than the maker's rating you typed in (${ratingTb} TB). It is past the maker's figure.`,
		);
	if (fullDays < LIFE_MIN_FULL_DAYS)
		return none(
			"not-yet",
			`neod has counted for ${days(fullDays)}. It says how long a drive lasts after ${LIFE_MIN_FULL_DAYS} days.`,
		);
	if (rate < LIFE_IDLE_BYTES_PER_DAY)
		return none(
			"idle",
			`Almost nothing was written to this drive in the last ${days(fullDays)}.`,
		);
	let coarse = false;
	if (wearPercent !== null && wearPercent >= 2 && totalBytes !== null) {
		const left = (totalBytes * (100 - wearPercent)) / wearPercent / rate;
		coarse = wearPercent < LIFE_COARSE_WEAR && left < LIFE_COARSE_DAYS;
		if (!coarse)
			return {
				kind: "wear",
				days: left,
				basis: `Based on the drive's own wear figure (${wearPercent} % used after ${formatWritten(totalBytes)}) and ${rateWords(fullDays, rate)}.`,
				ask: false,
			};
	}
	if (ratingTb !== null && totalBytes !== null)
		return {
			kind: "rating",
			days: (ratingTb * 1e12 - totalBytes) / rate,
			basis: `Based on the maker's rating you typed in (${ratingTb} TB) and ${rateWords(fullDays, rate)}.`,
			ask: false,
		};
	if (coarse)
		return none(
			"coarse",
			"The wear figure is still too coarse for a number.",
			true,
		);
	if (wearPercent !== null && wearPercent < 2)
		return none(
			"low-wear",
			`The drive still says ${wearPercent} % worn, too little to work from.`,
			totalBytes !== null,
		);
	// the tile beside this sentence shows the wear: only the total is missing
	if (wearPercent !== null && totalBytes === null)
		return none(
			"nothing",
			`This drive says ${wearPercent} % worn, but not (yet) how much was written to it.`,
		);
	if (totalBytes !== null)
		return none(
			"no-wear",
			"This drive does not say how worn it is. With the maker's rating neod can estimate.",
			true,
		);
	return none(
		"nothing",
		"This drive does not say how worn it is or how much was written to it.",
	);
}

/** "about 3 months": weeks below 60 days, months below 345, half years below 5 years, then years, "over 10 years". */
export function lifeText(left: number): string {
	if (left < 60) {
		const weeks = Math.max(1, Math.round(left / 7));
		return `about ${weeks} ${weeks === 1 ? "week" : "weeks"}`;
	}
	if (left < 345) return `about ${Math.round(left / 30.4)} months`;
	const years = left / 365;
	if (years < 5) {
		const half = Math.round(years * 2) / 2;
		return `about ${String(half).replace(".5", " ½")} ${half === 1 ? "year" : "years"}`;
	}
	if (years <= 10) return `about ${Math.round(years)} years`;
	return "over 10 years";
}

/** The word of the tile "Time left". */
export const lifeValue = (
	estimate: Pick<LifeEstimate, "kind" | "days">,
): string =>
	estimate.days !== null
		? lifeText(estimate.days)
		: estimate.kind === "not-yet"
			? "Not yet"
			: "No estimate";

// ---- the page ----

/** The chip. */
export const DriveHealth = z.enum([
	"healthy",
	"warning",
	"failing",
	"asleep",
	"nodata",
]);
export type DriveHealth = z.infer<typeof DriveHealth>;

export const DRIVE_HEALTH_LABEL: Record<DriveHealth, string> = {
	healthy: "Healthy",
	warning: "Warning",
	failing: "Failing",
	asleep: "Asleep",
	nodata: "No health data",
};

/** The days of the card's small chart and the sheet's chart. */
export const DRIVE_CHART_DAYS = 30;

export const DriveDay = z.strictObject({
	day: DiskDayKey,
	/** Null: neod has not counted this day. */
	writtenBytes: Count.nullable(),
});
export type DriveDay = z.infer<typeof DriveDay>;

/**
 * What the card of a box's drive shows, without serial number, UUIDs and mount points (stored as `disk_drive.summary`; this box's
 * page takes partitions and actions from `disk.drives` and joins by `device`).
 */
export const DriveSummary = z.strictObject({
	/** `nvme0n1` */
	device: z.string().min(1).max(64),
	/** "NVMe SSD 1 TB" */
	title: z.string().min(1).max(128),
	bus: DriveBus,
	sizeBytes: Count,
	removable: z.boolean(),
	/** "Not in use": nothing mounts it or builds on it. */
	unused: z.boolean(),
	/** "Holds the system"; null when the drive can be changed. */
	lockedReason: z.string().max(128).nullable(),
	parts: z
		.array(
			z.strictObject({
				name: z.string().min(1).max(64),
				fsType: z.string().max(128).nullable(),
				sizeBytes: Count,
				usedBytes: Count.nullable(),
			}),
		)
		.max(128),
});
export type DriveSummary = z.infer<typeof DriveSummary>;

/** A reading without the raw table: the values the page shows ("From the drive"). */
export const DriveFacts = DriveReading.omit({ values: true });
export type DriveFacts = z.infer<typeof DriveFacts>;

export const DriveHealthView = z.strictObject({
	...DriveSummary.shape,
	box: BoxId,
	key: DriveKey,
	health: DriveHealth,
	/** The sentence of the banner or note and of the sheet ("No problems found."). */
	text: z.string().max(500),
	/** At this rate the drive lasts less than a year (the chip is then at least `warning`). */
	shortLife: z.boolean(),
	/** The last attempt: how it went and when. Null `state`: not asked yet. */
	state: DriveHealthState.nullable(),
	reason: DriveReadingReason.nullable(),
	checkedAt: Count.nullable(),
	/** The last good reading and when it was made; a sleeping or absent drive keeps it. */
	readAt: Count.nullable(),
	facts: DriveFacts.nullable(),
	/** "Total written", the drive's own count; null when the drive gives none or its unit is not known yet. */
	totalBytes: Count.nullable(),
	/** neod's own count since `countedSince`, shown when there is no `totalBytes`. */
	ownBytes: Count,
	countedSince: Count.nullable(),
	/** `DRIVE_CHART_DAYS` days, oldest first; the last one is today so far. */
	days: z.array(DriveDay).max(DRIVE_CHART_DAYS),
	/** "Written per day": the average of the `fullDays` full days before today; null when there is none. */
	bytesPerDay: Count.nullable(),
	fullDays: z.number().int().min(0).max(DRIVE_CHART_DAYS),
	ratingTb: z.number().positive().max(DRIVE_RATING_MAX_TB).nullable(),
	estimate: LifeEstimate,
});
export type DriveHealthView = z.infer<typeof DriveHealthView>;

/** A drive of `disk.drives` as the page gets it: with its key, by which the page joins a drive to its health. */
export const ListedDrive = Drive.extend({ key: DriveKey });
export type ListedDrive = z.infer<typeof ListedDrive>;

export const ListedDriveList = DriveList.extend({
	drives: z.array(ListedDrive).max(DRIVES_MAX),
});
export type ListedDriveList = z.infer<typeof ListedDriveList>;

// The router is `disk.health`: `list` answers `DriveHealthList`, `values` (`DriveKeyInput`) `DriveValues`, `check`
// (`DriveKeyInput`) and `setRating` (`DriveRatingInput`) the drive's `DriveHealthView` as it is afterwards.

export const DriveHealthList = z.strictObject({
	/** This box first. */
	boxes: z.array(
		z.strictObject({
			box: BoxId,
			/** As the owner names this computer, and its colour: the page heads each box's drives with them. */
			name: z.string().max(253),
			color: BoxColor.nullable(),
			away: BoxAway.nullable(),
			/** smartmontools is not installed there. */
			noTool: z.boolean(),
		}),
	),
	drives: z.array(DriveHealthView),
	at: Count,
});
export type DriveHealthList = z.infer<typeof DriveHealthList>;

export const DriveKeyInput = z.strictObject({ box: BoxId, key: DriveKey });
export type DriveKeyInput = z.infer<typeof DriveKeyInput>;

/** "All values from the drive", of the last good reading. */
export const DriveValues = z.strictObject({
	at: Count.nullable(),
	values: z.array(DriveValue).max(DRIVE_VALUES_MAX),
});
export type DriveValues = z.infer<typeof DriveValues>;

/** Null removes the rating. The server also refuses one that is not above what is already written. */
export const DriveRatingInput = z.strictObject({
	box: BoxId,
	key: DriveKey,
	ratingTb: z.number().positive().max(DRIVE_RATING_MAX_TB).nullable(),
});
export type DriveRatingInput = z.infer<typeof DriveRatingInput>;

/** Where a drive's sheet opens (Home items, links). */
export const driveHref = (box: string, key: string): string =>
	`/disk/drives/${box}/${key}`;
