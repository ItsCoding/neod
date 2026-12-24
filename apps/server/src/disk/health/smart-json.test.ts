import { readFileSync } from "node:fs";
import { DriveReading } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { driveTotal, judgeDrive } from "./rules.js";
import { readSmart, wearOf } from "./smart-json.js";

// `sata-ssd-old.json` and `nvme-new.json` are real `smartctl --json=c` answers of two drives (model and firmware strings
// replaced); the `handmade-` ones were not recorded from a drive.

const fixture = (name: string): string =>
	readFileSync(new URL(`./__fixtures__/${name}.json`, import.meta.url), "utf8");
const read = (name: string, exit = 0) => {
	const reading = readSmart(fixture(name), exit, 1000);
	// what leaves the helper is what the schema allows
	return DriveReading.parse(reading);
};
const smart = (over: object): string =>
	JSON.stringify({
		smartctl: { exit_status: 0 },
		device: { type: "sat", protocol: "ATA" },
		smart_support: { available: true, enabled: true },
		smart_status: { passed: true },
		...over,
	});
const attribute = (id: number, value: number, raw: number, over = {}) => ({
	id,
	name: "From_The_Drive",
	value,
	raw: { value: raw, string: String(raw) },
	...over,
});

describe("the old SATA SSD", () => {
	const reading = read("sata-ssd-old");

	test("its values", () => {
		expect(reading).toMatchObject({
			state: "ok",
			reason: null,
			rotational: false,
			passed: true,
			temperatureC: 40,
			powerOnHours: 1396,
			powerCycles: 28,
			reallocated: 0,
			pending: 0,
			uncorrectable: 0,
			crcErrors: 0,
			selfTest: "never",
			failedNow: false,
			failedPast: false,
		});
	});

	test("is 6 % worn: attribute 177 at 100 with raw 0 says nothing, the device statistics say 6", () => {
		expect(reading.wearPercent).toBe(6);
	});

	test("wrote 11.6 TB, not the 623 GB of its wrapped device statistics", () => {
		expect(reading.written).toEqual({
			bytes: 1_217_686_709 * 512,
			raw: 346_260,
		});
		const total = driveTotal(reading.written, null) as number;
		expect(total).toBe(346_260 * 32 * 2 ** 20);
		expect(total / 1e12).toBeCloseTo(11.6, 1);
		// the same once neod has found the unit itself
		expect(driveTotal(reading.written, 32 * 2 ** 20)).toBe(total);
	});

	test("is healthy", () => {
		expect(
			judgeDrive(reading, { badSectors: 0, crcErrors: 0, hot: false }),
		).toEqual({ health: "healthy", text: "No problems found." });
	});

	test("its table has our names and numbers, nothing smartctl or the drive printed", () => {
		expect(reading.values).toContainEqual({
			name: "Written (maker's unit)",
			value: "346260",
		});
		expect(reading.values).toContainEqual({
			name: "Sectors written",
			value: "1217686709",
		});
		for (const { name, value } of reading.values) {
			expect(name).not.toContain("_");
			expect(value).toMatch(/^\d+$/);
		}
		expect(JSON.stringify(reading)).not.toMatch(
			/Example SSD|EXAMPLE1|Reallocated_Sector|\/dev/,
		);
	});
});

describe("the new NVMe drive", () => {
	// exit 4: "Read Self-test Log failed"; the rest of the answer is whole
	const reading = read("nvme-new", 4);

	test("a failed self-test log is still a good answer", () => {
		expect(reading).toMatchObject({
			state: "ok",
			reason: null,
			selfTest: null,
			passed: true,
			rotational: false,
			wearPercent: 0,
			temperatureC: 55,
			powerOnHours: 0,
			powerCycles: 2,
			sparePercent: 100,
			spareLimit: 1,
			criticalWarning: 0,
			mediaErrors: 0,
			reallocated: null,
		});
		expect(reading.written).toEqual({ bytes: 244_090 * 512_000, raw: null });
	});
});

describe("bits of the exit status", () => {
	test.each([8, 16, 32, 64, 128, 248])(
		"status %i says the drive has a problem, not that the tool failed",
		(exit) => {
			expect(read("sata-ssd-old", exit).state).toBe("ok");
		},
	);

	test("exit 3 is a sleeping disk, with and without an answer", () => {
		expect(read("handmade-standby", 3)).toMatchObject({
			state: "asleep",
			reason: null,
		});
		expect(readSmart("", 3, 1).state).toBe("asleep");
		// the status of the JSON counts when the process's own is not known
		expect(readSmart(fixture("handmade-standby"), null, 1).state).toBe(
			"asleep",
		);
	});

	test("a cut answer, no answer and no JSON object are failures that quote nothing", () => {
		const cut = fixture("handmade-usb-bridge").slice(0, 400);
		expect(cut).toContain("EXAMPLE-SERIAL");
		for (const text of [cut, "", "[1]", "null"]) {
			const reading = readSmart(text, 0, 1);
			expect(reading).toMatchObject({ state: "failed", reason: "error" });
			expect(JSON.stringify(reading)).not.toContain("SERIAL");
		}
	});
});

describe("drives that answer less", () => {
	test("a USB adapter that passes data on", () => {
		const reading = read("handmade-usb-bridge");
		expect(reading).toMatchObject({
			state: "ok",
			rotational: true,
			temperatureC: 30,
			written: null,
			wearPercent: null,
			selfTest: null,
		});
		// no serial number, WWN or model anywhere in the answer
		expect(JSON.stringify(reading)).not.toMatch(/SERIAL|Example|wwn|naa/i);
		// attribute 194 packs more than the temperature into its raw value
		expect(reading.values).toContainEqual({
			name: "Temperature (°C)",
			value: "30",
		});
	});

	test("an adapter smartctl does not know", () => {
		expect(read("handmade-usb-unknown", 1)).toMatchObject({
			state: "unsupported",
			reason: "usb-adapter",
		});
	});

	test("SMART switched off, or not there", () => {
		expect(read("handmade-smart-off", 4)).toMatchObject({
			state: "unsupported",
			reason: "smart-off",
		});
		expect(
			readSmart(smart({ smart_support: { available: false } }), 0, 1),
		).toMatchObject({ state: "unsupported", reason: "no-smart" });
		const nothing = JSON.stringify({ smartctl: { exit_status: 2 } });
		expect(readSmart(nothing, 2, 1)).toMatchObject({
			state: "failed",
			reason: "error",
		});
		expect(readSmart(nothing, 0, 1)).toMatchObject({
			state: "unsupported",
			reason: "no-smart",
		});
	});

	test("a failing NVMe drive: values, and the last test that was not aborted", () => {
		const reading = read("handmade-failing-nvme", 8);
		expect(reading).toMatchObject({
			state: "ok",
			passed: false,
			criticalWarning: 1,
			mediaErrors: 152,
			sparePercent: 4,
			selfTest: { passed: false, atHours: 10_100 },
		});
		expect(JSON.stringify(reading)).not.toMatch(/SERIAL|Example/);
	});

	test("numbers above 2^53, negative and fractional ones are not known", () => {
		const reading = DriveReading.parse(
			readSmart(
				smart({
					logical_block_size: 512,
					power_on_time: { hours: 2 ** 60 },
					power_cycle_count: -1,
					temperature: { current: 9000 },
					ata_smart_attributes: {
						table: [
							attribute(5, 100, 1.5),
							attribute(241, 100, 2 ** 54),
							attribute(197, 100, 0, {
								raw: { value: 2 ** 60, string: "0x1000000000000000" },
							}),
						],
					},
					ata_device_statistics: {
						pages: [{ number: 1, table: [{ offset: 24, value: 2 ** 50 }] }],
					},
				}),
				0,
				1,
			),
		);
		expect(reading).toMatchObject({
			powerOnHours: null,
			powerCycles: null,
			temperatureC: null,
			reallocated: null,
			pending: null,
			written: null,
		});
	});

	test("an attribute's count is the number smartctl shows, not what is packed beside it", () => {
		const reading = readSmart(
			smart({
				ata_smart_attributes: {
					table: [
						attribute(5, 100, 0, {
							raw: { value: 8_589_934_600, string: "8 (0 2)" },
						}),
						attribute(9, 100, 0, {
							raw: { value: 999_999_999, string: "1396h+05m+12.345s" },
						}),
						attribute(12, 100, 0, { raw: { value: 7, string: "0x0007" } }),
						attribute(5, 100, 0, { when_failed: "past" }),
					],
				},
			}),
			0,
			1,
		);
		expect(reading).toMatchObject({
			reallocated: 8,
			powerOnHours: 1396,
			powerCycles: 7,
			failedPast: true,
			failedNow: false,
		});
	});

	test("a device statistic the drive calls invalid is not used", () => {
		const reading = readSmart(
			smart({
				ata_device_statistics: {
					pages: [
						{
							number: 1,
							table: [{ offset: 24, value: 5000, flags: { valid: false } }],
						},
					],
				},
				ata_smart_attributes: { table: [attribute(246, 100, 70)] },
			}),
			0,
			1,
		);
		expect(reading.written).toEqual({ bytes: null, raw: 70 });
	});
});

describe("wear", () => {
	const table = (...entries: object[]) => ({
		ata_smart_attributes: { table: entries },
	});

	test("NVMe, then the device statistics, then a life attribute", () => {
		const statistics = {
			ata_device_statistics: {
				pages: [{ number: 7, table: [{ offset: 8, value: 6 }] }],
			},
		};
		expect(
			wearOf({
				nvme_smart_health_information_log: { percentage_used: 101 },
				...statistics,
			}),
		).toBe(101);
		expect(wearOf({ ...statistics, ...table(attribute(231, 40, 1)) })).toBe(6);
		expect(wearOf(table(attribute(177, 98, 42), attribute(231, 40, 1)))).toBe(
			60,
		);
		expect(wearOf(table(attribute(202, 90, 3)))).toBe(10);
		expect(wearOf(table(attribute(233, 70, 3)))).toBe(30);
	});

	test("100 with a raw value of 0 is not reported, not 0 % worn", () => {
		expect(wearOf(table(attribute(177, 100, 0)))).toBeNull();
		// a drive that counts and is new says 0
		expect(wearOf(table(attribute(177, 100, 3)))).toBe(0);
		// the next attribute may say something
		expect(wearOf(table(attribute(231, 100, 0), attribute(177, 93, 60)))).toBe(
			7,
		);
		expect(wearOf({})).toBeNull();
		expect(wearOf(table(attribute(177, 253, 1)))).toBeNull();
	});
});
