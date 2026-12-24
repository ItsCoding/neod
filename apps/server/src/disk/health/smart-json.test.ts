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

/** What smartctl prints where `--nocheck` ends the run. */
const saying = (mode: string): string =>
	JSON.stringify({
		smartctl: {
			version: [7, 4],
			messages: [
				{
					string: `Device is in ${mode} mode, exit(3)`,
					severity: "information",
				},
			],
			exit_status: 3,
		},
		device: { type: "sat", protocol: "ATA" },
	});

describe("bits of the exit status", () => {
	test.each([8, 16, 32, 64, 128, 248])(
		"status %i says the drive has a problem, not that the tool failed",
		(exit) => {
			expect(read("sata-ssd-old", exit).state).toBe("ok");
		},
	);

	test("exit 3 with smartctl's word of standby is a sleeping disk", () => {
		expect(read("handmade-standby", 3)).toMatchObject({
			state: "asleep",
			reason: null,
		});
		// the status of the JSON counts when the process's own is not known
		expect(readSmart(fixture("handmade-standby"), null, 1).state).toBe(
			"asleep",
		);
		for (const mode of ["STANDBY_Y", "STANDBY (OS)", "STANDBY BY TIMER"])
			expect(readSmart(saying(mode), 3, 1).state, mode).toBe("asleep");
	});

	// smartctl 7.4 answers so when CHECK POWER MODE itself fails: a virtual disk, or an adapter that does not pass it on
	test("a drive that could not be asked for its power mode is not asleep", () => {
		expect(readSmart(saying("SLEEP"), 3, 1)).toMatchObject({
			state: "failed",
			reason: "error",
		});
		// nor is one that says nothing at all
		for (const text of ["", '{"smartctl":{"exit_status":3}}'])
			expect(readSmart(text, 3, 1), text).toMatchObject({
				state: "failed",
				reason: "error",
			});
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
	// the attributes by the names smartctl's drive database gives them
	const life231 = (value: number, raw: number) =>
		attribute(231, value, raw, { name: "SSD_Life_Left" });
	const wearout233 = (value: number, raw: number) =>
		attribute(233, value, raw, { name: "Media_Wearout_Indicator" });
	const remain202 = (value: number, raw: number) =>
		attribute(202, value, raw, { name: "Percent_Lifetime_Remain" });
	const levelling177 = (value: number, raw: number) =>
		attribute(177, value, raw, { name: "Wear_Leveling_Count" });
	const statistics = (value: number) => ({
		ata_device_statistics: {
			pages: [{ number: 7, table: [{ offset: 8, value }] }],
		},
	});

	test("NVMe, then the device statistics, then a life attribute", () => {
		expect(
			wearOf({
				nvme_smart_health_information_log: { percentage_used: 101 },
				...statistics(6),
			}),
		).toBe(101);
		expect(wearOf({ ...statistics(6), ...table(life231(90, 1)) })).toBe(6);
		expect(wearOf(table(levelling177(98, 42), life231(40, 1)))).toBe(60);
		expect(wearOf(table(remain202(90, 3)))).toBe(10);
		expect(wearOf(table(wearout233(70, 0)))).toBe(30);
	});

	test("100 with a raw value of 0 is not reported, not 0 % worn", () => {
		expect(wearOf(table(levelling177(100, 0)))).toBeNull();
		// a drive that counts and is new says 0
		expect(wearOf(table(levelling177(100, 3)))).toBe(0);
		// the next attribute may say something
		expect(wearOf(table(remain202(100, 0), levelling177(93, 60)))).toBe(7);
		expect(wearOf({})).toBeNull();
		expect(wearOf(table(levelling177(253, 1)))).toBeNull();
	});

	test("a SandForce SSD that does not report its life is not 100 % worn", () => {
		const sandforce = table(
			life231(100, 0),
			attribute(233, 0, 1234, { name: "SandForce_Internal" }),
		);
		expect(wearOf(sandforce)).toBeNull();
		// a drive with 231 is judged by 231 only, whatever its 233 is called
		expect(wearOf(table(life231(100, 0), wearout233(1, 1234)))).toBeNull();
		expect(
			wearOf(
				table(
					attribute(231, 100, 0, { name: "Temperature_Celsius" }),
					wearout233(40, 1234),
				),
			),
		).toBeNull();
		// and 233 at 100 may as well count what was written
		expect(wearOf(table(wearout233(100, 45_000)))).toBeNull();
	});

	test("an attribute that means something else is not wear", () => {
		// a WD SSD counts GB written in 233, a hard disk address mark errors in 202
		expect(
			wearOf(
				table(attribute(233, 100, 45_000, { name: "NAND_GB_Written_TLC" })),
			),
		).toBeNull();
		expect(
			wearOf(table(attribute(202, 1, 5, { name: "Data_Address_Mark_Errs" }))),
		).toBeNull();
		expect(
			wearOf(table(attribute(177, 1, 5, { name: "Wear_Range_Delta" }))),
		).toBeNull();
		expect(wearOf(table(attribute(233, 8, 1234)))).toBeNull();
	});

	test("a drive smartctl does not know has only the figures the standard defines", () => {
		const unknown = {
			in_smartctl_database: false,
			...table(wearout233(1, 1234), levelling177(2, 9)),
		};
		expect(wearOf(unknown)).toBeNull();
		expect(wearOf({ ...unknown, ...statistics(6) })).toBe(6);
	});

	test("a hard disk has no wear", () => {
		expect(
			wearOf({ rotation_rate: 7200, ...table(wearout233(1, 0)) }),
		).toBeNull();
		expect(wearOf({ rotation_rate: 5400, ...statistics(6) })).toBeNull();
	});

	test("two figures that contradict each other say nothing", () => {
		expect(wearOf({ ...statistics(6), ...table(life231(40, 1)) })).toBeNull();
		expect(wearOf({ ...statistics(100), ...table(life231(95, 1)) })).toBeNull();
		// a few percent apart is the same answer counted two ways
		expect(wearOf({ ...statistics(6), ...table(life231(90, 1)) })).toBe(6);
	});

	// Every pair of the two figures of a SATA SSD. Down: the device statistics' percent used, which counts past 100. Across:
	// the value of the maker's life attribute, percent left, which stops at the bottom of its scale (raw value 5: it reports).
	// `-`: the drive does not give the figure, or (in the answer) neod shows no wear.
	const _ = null;
	const LIFE = [0, 1, 90, 99, 100, 120, 255, _] as const;
	test.each([
		// statistics, then the wear shown for each value of LIFE
		[0, [_, _, 0, 0, 0, 0, 0, 0]],
		[6, [_, _, 6, 6, 6, 6, 6, 6]],
		[90, [90, 90, _, _, _, 90, 90, 90]],
		[99, [99, 99, _, _, _, 99, 99, 99]],
		[100, [100, 100, _, _, _, 100, 100, 100]],
		[120, [120, 120, _, _, _, 120, 120, 120]],
		[255, [255, 255, _, _, _, 255, 255, 255]],
		[_, [100, 99, 10, 1, 0, _, _, _]],
	] as const)("statistics %s against every life value", (used, shown) => {
		expect(
			LIFE.map((value) =>
				wearOf({
					...(used === null ? {} : statistics(used)),
					...(value === null ? {} : table(life231(value, 5))),
				}),
			),
		).toEqual(shown);
	});

	test("a drive far past its life is warned about, not healthy", () => {
		const reading = readSmart(
			smart({ ...statistics(140), ...table(life231(1, 5)) }),
			0,
			1,
		);
		expect(
			judgeDrive(reading, { badSectors: null, crcErrors: null, hot: false }),
		).toMatchObject({ health: "warning" });
	});

	test("a life value of 0 is a drive with no life left, unless its raw value is 0 too", () => {
		expect(wearOf(table(life231(0, 5)))).toBe(100);
		expect(wearOf(table(remain202(0, 100)))).toBe(100);
		expect(wearOf(table(life231(0, 0)))).toBeNull();
		expect(wearOf(table(remain202(0, 0)))).toBeNull();
		// 233 and 177 are also smartctl's default names, and no drive that means wear by them goes below 1
		expect(wearOf(table(wearout233(0, 1234)))).toBeNull();
		expect(wearOf(table(levelling177(0, 1234)))).toBeNull();
	});
});

describe("a value below the maker's limit", () => {
	const flagged = (id: number, when: string, prefailure: boolean) =>
		attribute(id, 40, 60, {
			thresh: 45,
			when_failed: when,
			flags: { prefailure },
		});
	const judged = (...table: object[]) => {
		const reading = readSmart(
			smart({ rotation_rate: 7200, ata_smart_attributes: { table } }),
			0,
			1,
		);
		return {
			failedNow: reading.failedNow,
			health: judgeDrive(reading, {
				badSectors: null,
				crcErrors: null,
				hot: false,
			}).health,
		};
	};

	test("a warm hard disk whose airflow temperature is below its limit is healthy", () => {
		for (const when of ["now", "past"])
			expect(judged(flagged(190, when, false))).toEqual({
				failedNow: false,
				health: "healthy",
			});
	});

	test("only an attribute the drive marks as pre-failure, below its limit now, is failing", () => {
		expect(judged(flagged(3, "now", true))).toEqual({
			failedNow: true,
			health: "failing",
		});
		expect(judged(flagged(3, "past", true))).toEqual({
			failedNow: false,
			health: "healthy",
		});
		expect(judged(flagged(9, "now", false))).toEqual({
			failedNow: false,
			health: "healthy",
		});
	});

	test("the drive's own verdict still counts", () => {
		const reading = readSmart(
			smart({
				smart_status: { passed: false },
				ata_smart_attributes: { table: [flagged(190, "now", false)] },
			}),
			8,
			1,
		);
		expect(
			judgeDrive(reading, { badSectors: null, crcErrors: null, hot: false }),
		).toMatchObject({ health: "failing" });
	});
});

describe("attribute 187", () => {
	const judged = (errors: number, more: object[] = []) => {
		const reading = readSmart(
			smart({
				rotation_rate: 7200,
				ata_smart_attributes: {
					table: [
						attribute(5, 100, 0),
						attribute(187, 1, errors),
						attribute(197, 100, 0),
						attribute(198, 100, 0),
						...more,
					],
				},
			}),
			0,
			1,
		);
		return {
			reading,
			...judgeDrive(reading, { badSectors: 0, crcErrors: 0, hot: false }),
		};
	};

	test("alone never makes a drive failing, at 100 and more", () => {
		for (const errors of [100, 150, 9000]) {
			const { health, text, reading } = judged(errors);
			expect(health).toBe("warning");
			expect(text).toBe(
				`${errors} reads failed for good. Keep your backups current and watch it.`,
			);
			expect(reading).toMatchObject({
				uncorrectable: 0,
				reportedUncorrectable: errors,
			});
		}
		expect(judged(1).text).toMatch(/^1 read failed for good\./);
	});

	test("is not added to the sectors", () => {
		const { health, text } = judged(150, [attribute(196, 100, 1)]);
		expect(health).toBe("warning");
		expect(text).not.toContain("sector");
	});
});
