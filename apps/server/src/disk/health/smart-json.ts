import {
	DRIVE_VALUES_MAX,
	type DriveReading,
	type DriveReadingReason,
	type DriveValue,
} from "@neo/shared";

// `smartctl --json=c -a` to a `DriveReading` (drive health 2.1). What a drive says is input from outside: only numbers and booleans
// of a fixed list of fields are taken, never a text of smartctl or of the drive (no model, serial number, WWN or firmware), and the
// names of "All values from the drive" are the ones below. Never throws, and no error of it carries a part of the output.

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Json => (isObj(v) ? v : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** A whole number from 0 up that is still exact; anything else is not known. */
const count = (v: unknown): number | null =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
const byte = (v: unknown): number | null => {
	const n = count(v);
	return n !== null && n <= 255 ? n : null;
};
const bool = (v: unknown): boolean | null =>
	typeof v === "boolean" ? v : null;
const times = (n: number | null, unit: number): number | null =>
	n === null ? null : count(n * unit);

/** The exit status smartctl is given for a disk in standby (`--nocheck=standby,3`). The status alone proves nothing. */
export const SMART_EXIT_ASLEEP = 3;
/** Bits of smartctl's exit status that say the drive was not opened (bit 0: command line, bit 1: open or identify failed). */
export const SMART_EXIT_NOT_OPENED = 0b11;

export function emptyReading(
	at: number,
	state: DriveReading["state"],
	reason: DriveReadingReason | null = null,
): DriveReading {
	return {
		at,
		state,
		reason,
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
}

/** The entry of a device statistics page at an offset, when the drive says it is valid. */
function deviceStatistic(
	json: Json,
	page: number,
	offset: number,
): number | null {
	for (const p of list(obj(json.ata_device_statistics).pages)) {
		if (obj(p).number !== page) continue;
		for (const entry of list(obj(p).table)) {
			const e = obj(entry);
			if (e.offset !== offset) continue;
			return obj(e.flags).valid === false ? null : count(e.value);
		}
	}
	return null;
}

const attributes = (json: Json): Json[] =>
	list(obj(json.ata_smart_attributes).table).map(obj);

const attribute = (json: Json, id: number): Json | undefined =>
	attributes(json).find((a) => a.id === id);

/**
 * The count of an attribute as smartctl shows it: the number its text starts with ("40 (Min/Max 20/55)", "1396h+05m"), else the
 * 48-bit raw value (several makers pack more than the count into it).
 */
function rawOf(entry: Json | undefined): number | null {
	const raw = obj(entry?.raw);
	const text = typeof raw.string === "string" ? raw.string : "";
	const lead = /^(\d{1,15})(?=$|\s|h\+)/.exec(text)?.[1];
	return lead === undefined ? count(raw.value) : Number(lead);
}
const attributeRaw = (json: Json, id: number): number | null =>
	rawOf(attribute(json, id));

/**
 * The attributes that count the life of an SSD down from 100, the most telling first, each with the name smartctl's drive database
 * gives it when it means that. Under any other name the same number counts something else (233: GB written, 202: address mark
 * errors of a hard disk, 231: a temperature).
 */
const LIFE_ATTRIBUTES = [
	[231, "SSD_Life_Left"],
	[233, "Media_Wearout_Indicator"],
	[202, "Percent_Lifetime_Remain"],
	[177, "Wear_Leveling_Count"],
] as const;
/** The device statistics and a life attribute of one drive further apart than this contradict each other. */
const WEAR_AGREE = 20;

function attributeWear(json: Json): number | null {
	// for a drive the database does not know, the names are smartctl's defaults: a guess
	if (json.in_smartctl_database === false) return null;
	// a drive with 231 counts its life there; its other figures are something else
	const only231 = attribute(json, 231) !== undefined;
	for (const [id, name] of LIFE_ATTRIBUTES) {
		if (only231 && id !== 231) break;
		const entry = attribute(json, id);
		if (entry?.name !== name) continue;
		const value = count(entry.value);
		if (value === null || value > 100) continue;
		const raw = count(obj(entry.raw).value);
		// at 100: a drive that does not report it (raw 0); 233 is then as likely a count of what was written
		if (value === 100 && (id === 233 || raw === 0)) continue;
		// at 0: no life left, unless not reported. 233 and 177 are also smartctl's default names, and no drive that means wear
		// by them goes below 1
		if (value === 0 && (id === 233 || id === 177 || raw === 0)) continue;
		return 100 - value;
	}
	return null;
}

/**
 * Percent used of what the maker expects: NVMe `percentage_used`, else the device statistics' "Percentage Used Endurance
 * Indicator", else a life attribute as `100 - value`. Null wherever that is not certain: no wear is better than a wrong one. The
 * hardware check uses this too.
 */
export function wearOf(reading: unknown): number | null {
	const json = obj(reading);
	const nvme = byte(
		obj(json.nvme_smart_health_information_log).percentage_used,
	);
	if (nvme !== null) return nvme;
	if ((count(json.rotation_rate) ?? 0) > 0) return null;
	const statistic = byte(deviceStatistic(json, 7, 8));
	const counted = attributeWear(json);
	if (statistic === null) return counted;
	// the statistics count past 100 and a life value cannot: past its life both say the same
	return counted !== null &&
		Math.abs(Math.min(statistic, 100) - counted) > WEAR_AGREE
		? null
		: statistic;
}

// ---- "All values from the drive" ----

/** Names of the attributes worth naming; any other is "Attribute <id>". */
const ATTRIBUTE_NAMES: Readonly<Record<number, string>> = {
	1: "Read error rate",
	5: "Reallocated sectors",
	9: "Power-on hours",
	12: "Power cycles",
	173: "Wear levelling (173)",
	177: "Wear levelling",
	187: "Reported uncorrectable errors",
	192: "Unsafe shutdowns",
	194: "Temperature (°C)",
	196: "Reallocation events",
	197: "Pending sectors",
	198: "Uncorrectable sectors",
	199: "Cable or connection errors",
	202: "Life left (202)",
	231: "Life left (231)",
	232: "Spare space left",
	233: "Wear indicator",
	241: "Written (maker's unit)",
	242: "Read (maker's unit)",
};

/** Device statistics as [page, offset, name]. */
const STATISTIC_NAMES: ReadonlyArray<readonly [number, number, string]> = [
	[1, 8, "Power-on resets"],
	[1, 24, "Sectors written"],
	[1, 32, "Write commands"],
	[1, 40, "Sectors read"],
	[1, 48, "Read commands"],
	[7, 8, "Endurance used (%)"],
];

const NVME_NAMES: ReadonlyArray<readonly [string, string]> = [
	["critical_warning", "Critical warning"],
	["temperature", "Temperature (°C)"],
	["available_spare", "Spare space left (%)"],
	["available_spare_threshold", "Spare space limit (%)"],
	["percentage_used", "Endurance used (%)"],
	["data_units_read", "Data units read"],
	["data_units_written", "Data units written"],
	["host_reads", "Read commands"],
	["host_writes", "Write commands"],
	["controller_busy_time", "Busy time (minutes)"],
	["power_cycles", "Power cycles"],
	["power_on_hours", "Power-on hours"],
	["unsafe_shutdowns", "Unsafe shutdowns"],
	["media_errors", "Media errors"],
	["num_err_log_entries", "Error log entries"],
	["warning_temp_time", "Minutes too warm"],
	["critical_comp_time", "Minutes far too hot"],
];

function valuesOf(json: Json): DriveValue[] {
	const out: DriveValue[] = [];
	const add = (name: string, n: number | null) => {
		if (n !== null) out.push({ name, value: String(n) });
	};
	const nvme = obj(json.nvme_smart_health_information_log);
	for (const [key, name] of NVME_NAMES) add(name, count(nvme[key]));
	for (const entry of attributes(json)) {
		const id = byte(entry.id);
		if (id !== null)
			add(ATTRIBUTE_NAMES[id] ?? `Attribute ${id}`, rawOf(entry));
	}
	for (const [page, offset, name] of STATISTIC_NAMES)
		add(name, deviceStatistic(json, page, offset));
	return out.slice(0, DRIVE_VALUES_MAX);
}

// ---- the self-test log ----

function ataSelfTest(json: Json): DriveReading["selfTest"] {
	const log = obj(json.ata_smart_self_test_log);
	const part = log.extended ?? log.standard;
	if (!isObj(part)) return null;
	const table = list(part.table).map(obj);
	if (table.length === 0) return part.count === 0 ? "never" : null;
	// newest first; a test that was aborted says nothing
	for (const entry of table) {
		const passed = bool(obj(entry.status).passed);
		if (passed !== null)
			return { passed, atHours: count(entry.lifetime_hours) };
	}
	return null;
}

function nvmeSelfTest(json: Json): DriveReading["selfTest"] {
	const log = json.nvme_self_test_log;
	if (!isObj(log)) return null;
	const table = list(log.table).map(obj);
	if (table.length === 0) return "never";
	for (const entry of table) {
		// NVMe: 0 is completed without error, 5 to 7 completed with a failure, 1 to 4 aborted
		const result = count(obj(entry.self_test_result).value);
		const passed =
			result === 0
				? true
				: result !== null && result >= 5 && result <= 7
					? false
					: null;
		if (passed !== null)
			return { passed, atHours: count(entry.power_on_hours) };
	}
	return null;
}

const unknownBridge = (json: Json): boolean =>
	list(obj(json.smartctl).messages).some((m) => {
		const text = obj(m).string;
		return typeof text === "string" && /unknown usb bridge/i.test(text);
	});

/**
 * Whether smartctl says the drive is in standby: "STANDBY", "STANDBY_Y", "STANDBY (OS)", or a SCSI drive's "LOW POWER" and
 * "STANDBY BY ...". Its "SLEEP" is not one of them: smartctl 7.4 says it when CHECK POWER MODE itself failed, so of a device
 * that cannot be asked (a virtual disk, an adapter that does not pass the command on).
 */
const saysStandby = (json: Json): boolean =>
	list(obj(json.smartctl).messages).some((m) => {
		const text = obj(m).string;
		return (
			typeof text === "string" && /^Device is in (STANDBY|LOW POWER)/.test(text)
		);
	});

/**
 * The reading of one run of smartctl. Its exit status is a bit field: bits 3 to 7 say the drive has a problem, not that the tool
 * failed, and bit 2 that one of the commands failed (an NVMe drive without a self-test log). The answer is judged by what is in
 * it. `exitCode` null: the status of the run is not known and the one in the JSON counts.
 */
export function readSmart(
	text: string,
	exitCode: number | null,
	at: number,
): DriveReading {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return emptyReading(at, "failed", "error");
	}
	if (!isObj(parsed)) return emptyReading(at, "failed", "error");
	const json = parsed;
	const exit = exitCode ?? count(obj(json.smartctl).exit_status);
	if (exit === SMART_EXIT_ASLEEP && saysStandby(json))
		return emptyReading(at, "asleep");

	const support = obj(json.smart_support);
	if (support.available === false)
		return emptyReading(at, "unsupported", "no-smart");
	if (support.enabled === false)
		return emptyReading(at, "unsupported", "smart-off");

	const status = obj(json.smart_status);
	const nvme = obj(json.nvme_smart_health_information_log);
	const isNvme =
		isObj(json.nvme_smart_health_information_log) ||
		obj(json.device).protocol === "NVMe";
	const table = attributes(json);
	const passed = bool(status.passed);
	if (
		passed === null &&
		table.length === 0 &&
		!isObj(json.nvme_smart_health_information_log)
	) {
		if (unknownBridge(json))
			return emptyReading(at, "unsupported", "usb-adapter");
		if (exit === null || (exit & (SMART_EXIT_NOT_OPENED | 0b100)) !== 0)
			return emptyReading(at, "failed", "error");
		return emptyReading(at, "unsupported", "no-smart");
	}

	const rotation = count(json.rotation_rate);
	const blockSize = count(json.logical_block_size) ?? 512;
	// NVMe data units are thousands of 512-byte blocks
	const bytes = isNvme
		? times(count(nvme.data_units_written), 512_000)
		: times(deviceStatistic(json, 1, 24), blockSize);
	const raw = isNvme
		? null
		: (attributeRaw(json, 241) ?? attributeRaw(json, 246));
	const temperature = obj(json.temperature).current ?? nvme.temperature;
	const attributeTemperature = attributeRaw(json, 194);
	const celsius =
		typeof temperature === "number"
			? temperature
			: attributeTemperature === null
				? null
				: attributeTemperature & 0xff;
	return {
		...emptyReading(at, "ok"),
		rotational: isNvme ? false : rotation === null ? null : rotation > 0,
		passed,
		wearPercent: wearOf(json),
		written: bytes === null && raw === null ? null : { bytes, raw },
		temperatureC:
			celsius !== null &&
			Number.isInteger(celsius) &&
			celsius >= -100 &&
			celsius <= 250
				? celsius
				: null,
		powerOnHours:
			count(obj(json.power_on_time).hours) ??
			count(nvme.power_on_hours) ??
			attributeRaw(json, 9),
		powerCycles:
			count(json.power_cycle_count) ??
			count(nvme.power_cycles) ??
			attributeRaw(json, 12),
		reallocated: attributeRaw(json, 5),
		pending: attributeRaw(json, 197),
		uncorrectable: attributeRaw(json, 198),
		reportedUncorrectable: attributeRaw(json, 187),
		crcErrors: attributeRaw(json, 199),
		mediaErrors: count(nvme.media_errors),
		criticalWarning: byte(nvme.critical_warning),
		sparePercent: byte(nvme.available_spare),
		spareLimit: byte(nvme.available_spare_threshold),
		// old-age attributes below their limit are no sign of failure, and "past" would never end
		failedNow: table.some(
			(a) => a.when_failed === "now" && obj(a.flags).prefailure === true,
		),
		selfTest: isNvme ? nvmeSelfTest(json) : ataSelfTest(json),
		values: valuesOf(json),
	};
}
