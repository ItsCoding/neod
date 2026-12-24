import type { DriveReading } from "@neo/shared";

// What neod says about a drive (drive health 2.1, 2.6 and 5; the table of spec 10a 3.10). Pure.

// ---- total written ----

/** The units attribute 241 or 246 is known in: a sector, 1 MiB, 32 MiB, 1 GiB, 1 GB. */
export const WRITE_UNITS: readonly number[] = [
	512,
	2 ** 20,
	32 * 2 ** 20,
	2 ** 30,
	1e9,
];
/** A device statistics counter of some drives holds 32 bits of 512-byte sectors and starts over after 2 TiB. */
const SECTOR_WRAP_BYTES = 2 ** 32 * 512;
/** Both counters are read one after the other: how much may be written in between. */
const COUNTER_SLACK_BYTES = 32 * 2 ** 20;
/**
 * The largest unit that may explain a wrap while the unit is not known yet: with steps of 1 GiB a figure would fit one drive in a
 * thousand by chance, with these less than one in 30 000.
 */
const GUESSED_UNIT_MAX = 32 * 2 ** 20;

/**
 * The bytes a drive says were written to it, or null when that cannot be told. `bytes` (NVMe data units, device statistics) has a
 * defined unit, but the device statistics may have wrapped; `raw` (attribute 241 or 246) has not wrapped, but its unit differs by
 * maker (`unit`: the one `unitOf` found, null while unknown). Where both are there and the attribute times a unit, cut to the width
 * of the wrapping counter, is the device statistics' figure, the attribute is right.
 */
export function driveTotal(
	written: DriveReading["written"],
	unit: number | null,
): number | null {
	if (written === null) return null;
	const { bytes, raw } = written;
	const exact = (n: number): number | null =>
		Number.isSafeInteger(n) ? n : null;
	if (bytes === null)
		return raw !== null && unit !== null ? exact(raw * unit) : null;
	if (raw === null) return bytes;
	const units = unit === null ? WRITE_UNITS : [unit];
	// the attribute is cut to its unit, so it may be one unit behind
	const slack = (u: number) => u + COUNTER_SLACK_BYTES;
	// the two agree as they are: nothing wrapped
	if (units.some((u) => Math.abs(raw * u - bytes) <= slack(u))) return bytes;
	const wrapped = units.filter((u) => {
		if (unit === null && u > GUESSED_UNIT_MAX) return false;
		const total = raw * u;
		if (!Number.isSafeInteger(total) || total <= bytes) return false;
		const apart =
			Math.abs((total % SECTOR_WRAP_BYTES) - (bytes % SECTOR_WRAP_BYTES)) %
			SECTOR_WRAP_BYTES;
		return Math.min(apart, SECTOR_WRAP_BYTES - apart) <= slack(u);
	});
	// no unit explains it: the attribute counts something else, and the device statistics stand
	if (wrapped.length === 0) return bytes;
	// two units would explain it: which total is right cannot be told
	return wrapped.length === 1 ? exact(raw * (wrapped[0] as number)) : null;
}

/** Where the search for the unit of attribute 241 started: the raw value and neod's own count of that moment. */
export interface UnitAnchor {
	raw: number;
	own: number;
}

export const UNIT_MIN_OWN_BYTES = 10e9;
export const UNIT_MIN_STEPS = 100;
const UNIT_TOLERANCE = 0.1;

/**
 * The unit of attribute 241 from neod's own count (2.6): what neod counted over the steps the attribute made since the anchor, once
 * that is at least 10 GB and 100 steps, if it is within 10 % of a known unit. Else the anchor moves to now and it is tried again.
 */
export function unitOf(
	anchor: UnitAnchor | null,
	now: UnitAnchor,
): { unit: number | null; anchor: UnitAnchor | null } {
	if (anchor === null) return { unit: null, anchor: now };
	const steps = now.raw - anchor.raw;
	const own = now.own - anchor.own;
	// a counter that went back starts the search again
	if (steps < 0 || own < 0) return { unit: null, anchor: now };
	if (own < UNIT_MIN_OWN_BYTES || steps < UNIT_MIN_STEPS)
		return { unit: null, anchor };
	const each = own / steps;
	const off = (u: number) => Math.abs(each - u) / u;
	const best = [...WRITE_UNITS].sort((a, b) => off(a) - off(b))[0] as number;
	return off(best) <= UNIT_TOLERANCE
		? { unit: best, anchor: null }
		: { unit: null, anchor: now };
}

// ---- the judgement ----

const HDD_HOT_C = 55;
const SSD_HOT_C = 70;
const NVME_HOT_C = 75;
/** ATA sectors that are bad from which a drive is failing. */
const SECTORS_FAILING = 100;
const WEAR_WARNING = 90;
const SPARE_MARGIN = 10;
/** NVMe `critical_warning`: 0x02 is the temperature, the others say the drive is failing. */
const CRITICAL_TEMPERATURE = 0x02;
const CRITICAL_FAILING: ReadonlyArray<readonly [number, string]> = [
	[0x01, "its spare space is nearly gone"],
	[0x04, "it says it is no longer reliable"],
	[0x08, "it can only be read now"],
	[0x10, "its protection against a power cut failed"],
];

const isNvme = (r: DriveReading): boolean =>
	r.mediaErrors !== null || r.criticalWarning !== null;

/** Over the temperature limit of its kind (or the drive says so itself). */
export function isHot(r: DriveReading): boolean {
	if (((r.criticalWarning ?? 0) & CRITICAL_TEMPERATURE) !== 0) return true;
	const limit = isNvme(r)
		? NVME_HOT_C
		: r.rotational === true
			? HDD_HOT_C
			: SSD_HOT_C;
	return r.temperatureC !== null && r.temperatureC >= limit;
}

/** Sectors (NVMe: reads and writes) that went wrong, as `disk_drive_day.bad_sectors` keeps them; null when the drive does not say. */
export function badSectorsOf(r: DriveReading): number | null {
	if (isNvme(r)) return r.mediaErrors;
	const known = [r.reallocated, r.pending, r.uncorrectable].filter(
		(n) => n !== null,
	);
	return known.length === 0 ? null : known.reduce((a, b) => a + b, 0);
}

/** What was seen of the drive before: the counts of a week ago and whether the reading before was too warm. */
export interface DriveBefore {
	badSectors: number | null;
	crcErrors: number | null;
	hot: boolean;
}

export interface DriveJudgement {
	health: "healthy" | "warning" | "failing";
	/** The sentence of the banner and of the sheet. */
	text: string;
}

const listed = (parts: string[]): string =>
	parts.length > 1
		? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`
		: (parts[0] ?? "");
const capital = (text: string): string =>
	`${text.charAt(0).toUpperCase()}${text.slice(1)}`;
const many = (n: number, one: string, more: string): string =>
	n === 1 ? `1 ${one}` : `${n} ${more}`;

export function judgeDrive(
	r: DriveReading,
	before: DriveBefore,
): DriveJudgement {
	const nvme = isNvme(r);
	const bad = badSectorsOf(r);
	const badWords =
		bad === null || bad === 0
			? null
			: nvme
				? `${many(bad, "read or write", "reads or writes")} went wrong`
				: `${many(bad, "sector", "sectors")} could not be read or ${bad === 1 ? "was" : "were"} replaced`;

	const failing: string[] = [];
	const critical = CRITICAL_FAILING.filter(
		([bit]) => ((r.criticalWarning ?? 0) & bit) !== 0,
	).map(([, words]) => words);
	const sectorsFailing = !nvme && bad !== null && bad >= SECTORS_FAILING;
	if (badWords && (sectorsFailing || (nvme && critical.length > 0)))
		failing.push(badWords);
	failing.push(...critical);
	if (r.failedNow) failing.push("one of its values is below the maker's limit");
	// smartctl derives `passed` of an NVMe drive from its critical warning: a drive that is only too warm is not failing
	if (
		r.passed === false &&
		failing.length === 0 &&
		r.criticalWarning !== CRITICAL_TEMPERATURE
	)
		failing.push("the drive itself says so");
	if (failing.length > 0)
		return {
			health: "failing",
			text: `This drive is failing: ${listed(failing)}. Copy what you need off it now and replace it.`,
		};

	const warnings: string[] = [];
	if (badWords) {
		const more =
			before.badSectors !== null && bad !== null ? bad - before.badSectors : 0;
		warnings.push(
			more > 0
				? `${badWords} (${more} more than a week ago)`
				: (badWords as string),
		);
	}
	// errors, not sectors, and they alone never make a drive failing
	const reads = r.reportedUncorrectable ?? 0;
	if (reads > 0)
		warnings.push(`${many(reads, "read", "reads")} failed for good`);
	if (r.wearPercent !== null && r.wearPercent >= WEAR_WARNING)
		warnings.push(`${r.wearPercent} % of its expected life is used`);
	if (
		nvme &&
		r.sparePercent !== null &&
		r.spareLimit !== null &&
		r.sparePercent <= r.spareLimit + SPARE_MARGIN
	)
		warnings.push(`its spare space is running low (${r.sparePercent} % left)`);
	// only two readings in a row: one warm moment is not a warning
	if (isHot(r) && before.hot)
		warnings.push(
			r.temperatureC === null
				? "it is too warm"
				: `it is too warm (${r.temperatureC} °C)`,
		);
	if (r.selfTest !== null && r.selfTest !== "never" && !r.selfTest.passed)
		warnings.push("its last self-test failed");
	const cable =
		r.crcErrors !== null &&
		before.crcErrors !== null &&
		r.crcErrors > before.crcErrors;

	const text = [
		warnings.length > 0
			? `${capital(listed(warnings))}. Keep your backups current and watch it.`
			: "",
		cable
			? "New errors of the cable or connection were counted. Check the cable or connection."
			: "",
	]
		.filter(Boolean)
		.join(" ");
	return text === ""
		? { health: "healthy", text: "No problems found." }
		: { health: "warning", text };
}
