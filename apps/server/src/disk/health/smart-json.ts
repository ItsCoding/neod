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

/** The exit status smartctl is given for a disk in standby (`--nocheck=standby,3`); no other outcome has it. */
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
		crcErrors: null,
		mediaErrors: null,
		criticalWarning: null,
		sparePercent: null,
		spareLimit: null,
		failedNow: false,
		failedPast: false,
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

/** The attributes whose normalised value counts the life of an SSD down from 100, the most telling first. */
const LIFE_ATTRIBUTES = [231, 233, 202, 177] as const;

/**
 * Percent used of what the maker expects, the first that answers: NVMe `percentage_used`, the device statistics' "Percentage Used
 * Endurance Indicator", a life attribute as `100 - value`. A value of 100 with a raw value of 0 is a drive that does not report it,
 * not a drive that is 0 % worn. The hardware check uses this too.
 */
export function wearOf(reading: unknown): number | null {
	const json = obj(reading);
	const nvme = byte(
		obj(json.nvme_smart_health_information_log).percentage_used,
	);
	if (nvme !== null) return nvme;
	const statistic = byte(deviceStatistic(json, 7, 8));
	if (statistic !== null) return statistic;
	for (const id of LIFE_ATTRIBUTES) {
		const entry = attribute(json, id);
		const value = count(entry?.value);
		if (value === null || value > 100) continue;
		if (value === 100 && count(obj(entry?.raw).value) === 0) continue;
		return 100 - value;
	}
	return null;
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
 * The reading of one run of smartctl. Its exit status is a bit field: bits 3 to 7 say the drive has a problem, not that the tool
 * failed, and bit 2 that one of the commands failed (an NVMe drive without a self-test log). The answer is judged by what is in
 * it. `exitCode` null: the status of the run is not known and the one in the JSON counts.
 */
export function readSmart(
	text: string,
	exitCode: number | null,
	at: number,
): DriveReading {
	if (exitCode === SMART_EXIT_ASLEEP) return emptyReading(at, "asleep");
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return emptyReading(at, "failed", "error");
	}
	if (!isObj(parsed)) return emptyReading(at, "failed", "error");
	const json = parsed;
	const exit = exitCode ?? count(obj(json.smartctl).exit_status);
	if (exit === SMART_EXIT_ASLEEP) return emptyReading(at, "asleep");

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
	const uncorrectable = [attributeRaw(json, 198), attributeRaw(json, 187)]
		.filter((n) => n !== null)
		.sort((a, b) => b - a)[0];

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
		uncorrectable: uncorrectable ?? null,
		crcErrors: attributeRaw(json, 199),
		mediaErrors: count(nvme.media_errors),
		criticalWarning: byte(nvme.critical_warning),
		sparePercent: byte(nvme.available_spare),
		spareLimit: byte(nvme.available_spare_threshold),
		failedNow: table.some((a) => a.when_failed === "now"),
		failedPast: table.some((a) => a.when_failed === "past"),
		selfTest: isNvme ? nvmeSelfTest(json) : ataSelfTest(json),
		values: valuesOf(json),
	};
}
