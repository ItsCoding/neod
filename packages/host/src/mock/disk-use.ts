import type { DriveReading } from "@neo/shared";
import { MOCK_DRIVE_IDS } from "./drives.js";

// What the drives of the mock host say about themselves, and what was written to them in the last 30 days, for every situation of
// Disk > Drives. `NEO_MOCK_DRIVE_HEALTH` picks one (default `healthy`):
//   healthy  every drive is fine
//   worn     the system drive writes about 200 GB a day and has less than a year left
//   failing  the system drive is failing
//   unused   as healthy: the spare disk of the mock host is never in use
//   nowear   the data disk does not say how worn it is
//   twodays  neod has counted for two days
//   notool   the second box has no smartmontools
//   boxoff   the second box does not answer (the server seeds what it last said)
// The USB stick passes no health data on in any of them. All numbers are invented.

export const MOCK_DRIVE_SCENARIOS = [
	"healthy",
	"worn",
	"failing",
	"unused",
	"nowear",
	"twodays",
	"notool",
	"boxoff",
] as const;
export type MockDriveScenario = (typeof MOCK_DRIVE_SCENARIOS)[number];

export const mockDriveScenario = (env: string | undefined): MockDriveScenario =>
	MOCK_DRIVE_SCENARIOS.find((s) => s === env) ?? "healthy";

// ---- what a drive says ----

const NOTHING: Omit<DriveReading, "at" | "state" | "reason"> = {
	rotational: null,
	passed: null,
	wearPercent: null,
	written: null,
	temperatureC: null,
	powerOnHours: null,
	powerCycles: null,
	reallocated: null,
	pending: null,
	uncorrectable: null,
	reportedUncorrectable: null,
	crcErrors: null,
	mediaErrors: null,
	criticalWarning: null,
	sparePercent: null,
	spareLimit: null,
	failedNow: false,
	selfTest: null,
	values: [],
};

interface Figures {
	wear: number | null;
	written: number;
	temperature: number;
	hours: number;
	cycles: number;
}

/** A self-test that passed this long ago, in hours the drive was on. */
const TESTED_AGO = 96;

const value = (name: string, of: number | string | null) => ({
	name,
	value: of === null ? "not reported" : String(of),
});

function nvme(at: number, f: Figures, failing: boolean): DriveReading {
	const errors = failing ? 152 : 0;
	const spare = failing ? 4 : 100;
	return {
		...NOTHING,
		at,
		state: "ok",
		reason: null,
		rotational: false,
		passed: !failing,
		wearPercent: f.wear,
		written: { bytes: f.written, raw: null },
		temperatureC: f.temperature,
		powerOnHours: f.hours,
		powerCycles: f.cycles,
		mediaErrors: errors,
		criticalWarning: failing ? 1 : 0,
		sparePercent: spare,
		spareLimit: 10,
		selfTest: {
			passed: !failing,
			atHours: failing ? f.hours : f.hours - TESTED_AGO,
		},
		values: [
			value("critical_warning", failing ? "0x01" : "0x00"),
			value("available_spare", spare),
			value("percentage_used", f.wear),
			value("data_units_written", Math.round(f.written / 512_000)),
			value("media_errors", errors),
			value("temperature", f.temperature),
		],
	};
}

function sata(at: number, f: Figures, tested: boolean): DriveReading {
	return {
		...NOTHING,
		at,
		state: "ok",
		reason: null,
		rotational: false,
		passed: true,
		wearPercent: f.wear,
		written: { bytes: f.written, raw: null },
		temperatureC: f.temperature,
		powerOnHours: f.hours,
		powerCycles: f.cycles,
		reallocated: 0,
		pending: 0,
		uncorrectable: 0,
		reportedUncorrectable: null,
		crcErrors: 0,
		selfTest: tested
			? { passed: true, atHours: f.hours - TESTED_AGO }
			: "never",
		values: [
			value("Reallocated_Sector_Ct", 0),
			value("Power_On_Hours", f.hours),
			value("Power_Cycle_Count", f.cycles),
			value("Temperature_Celsius", f.temperature),
			value("UDMA_CRC_Error_Count", 0),
			value("Total_LBAs_Written", Math.round(f.written / 512)),
		],
	};
}

const YEAR_HOURS = 8766;
const MONTH_HOURS = 731;

/** The reading of a drive of the mock host by its id (`drives.ts`). */
export function mockDriveReading(o: {
	scenario: MockDriveScenario;
	driveId: string;
	at: number;
}): DriveReading {
	const { scenario, driveId, at } = o;
	const two = scenario === "twodays";
	if (driveId === MOCK_DRIVE_IDS.usb)
		return { ...NOTHING, at, state: "unsupported", reason: "usb-adapter" };
	if (driveId === MOCK_DRIVE_IDS.second) {
		if (scenario === "notool")
			return { ...NOTHING, at, state: "no-tool", reason: null };
		return nvme(
			at,
			{
				wear: two ? 0 : 2,
				written: two ? 0.9e12 : 3.2e12,
				temperature: 41,
				hours: 2 * MONTH_HOURS,
				cycles: 12,
			},
			false,
		);
	}
	if (driveId === MOCK_DRIVE_IDS.system) {
		const figures: Figures =
			scenario === "worn"
				? {
						wear: 71,
						written: 41.3e12,
						temperature: 46,
						hours: YEAR_HOURS + 2 * MONTH_HOURS,
						cycles: 63,
					}
				: {
						wear: scenario === "failing" ? 38 : 4,
						written: 14.2e12,
						temperature: scenario === "failing" ? 52 : 38,
						hours: YEAR_HOURS,
						cycles: 41,
					};
		return nvme(at, figures, scenario === "failing");
	}
	if (driveId === MOCK_DRIVE_IDS.data)
		return sata(
			at,
			{
				wear: scenario === "nowear" ? null : 6,
				written: 6.2e12,
				temperature: 33,
				hours: YEAR_HOURS + 7 * MONTH_HOURS,
				cycles: 22,
			},
			true,
		);
	return sata(
		at,
		{
			wear: 0,
			written: 300e9,
			temperature: 31,
			hours: 3 * MONTH_HOURS,
			cycles: 17,
		},
		false,
	);
}

// ---- what was written ----

export interface MockDriveHistory {
	box: "local" | "second";
	driveId: string;
	/** Bytes written on each day before today, `[0]` yesterday. */
	days: number[];
	/** Set when the box is away: when the drive was last read, in local days before today and the time of day. */
	lastRead?: { daysAgo: number; hour: number; minute: number };
}

const GB = 1e9;
const DAYS = 30;

/** `DAYS` days of about `mean` GB each, which average exactly `mean`; the same every time. */
function series(mean: number, swing: number, seed: number): number[] {
	let x = seed;
	const random = () => {
		x = (x * 9301 + 49297) % 233280;
		return x / 233280;
	};
	const days = Array.from({ length: DAYS }, () =>
		Math.round(mean * (1 + (random() - 0.5) * swing)),
	);
	let diff = mean * DAYS - days.reduce((a, b) => a + b, 0);
	for (let i = 0; diff !== 0; i = (i + 7) % DAYS) {
		const step = Math.sign(diff);
		const day = days[i] ?? 0;
		if (day + step >= 0) {
			days[i] = day + step;
			diff -= step;
		}
	}
	return days.map((gb) => gb * GB);
}

const idle = (): number[] => Array(DAYS).fill(0);

/** The stick is written to now and then. */
const sometimes = (): number[] =>
	idle().map((_, i) => ([4, 11, 18, 25].includes(i) ? 12 * GB : 0));

export function mockDriveHistory(
	scenario: MockDriveScenario,
): MockDriveHistory[] {
	const worn = scenario === "worn";
	const system = worn ? series(200, 0.45, 5) : series(40, 0.6, 11);
	const data = scenario === "nowear" ? series(12, 0.9, 3) : series(12, 0.5, 17);
	const second = series(90, 0.7, 29);
	const history: MockDriveHistory[] = [
		{ box: "local", driveId: MOCK_DRIVE_IDS.system, days: system },
		{ box: "local", driveId: MOCK_DRIVE_IDS.data, days: data },
		{ box: "local", driveId: MOCK_DRIVE_IDS.spare, days: idle() },
		{ box: "local", driveId: MOCK_DRIVE_IDS.usb, days: sometimes() },
		{ box: "second", driveId: MOCK_DRIVE_IDS.second, days: second },
	];
	if (scenario === "twodays") {
		const [a, b, c, d, e] = history as [
			MockDriveHistory,
			MockDriveHistory,
			MockDriveHistory,
			MockDriveHistory,
			MockDriveHistory,
		];
		a.days = [36 * GB, 44 * GB];
		b.days = [11 * GB, 13 * GB];
		c.days = [0, 0];
		d.days = [0, 0];
		e.days = [120 * GB, 550 * GB];
	}
	if (scenario === "boxoff") {
		const box = history.at(-1) as MockDriveHistory;
		box.lastRead = { daysAgo: 1, hour: 21, minute: 40 };
		box.days[0] = 71 * GB;
	}
	return history;
}
