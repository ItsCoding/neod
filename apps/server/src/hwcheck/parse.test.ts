import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { HwResult } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	buildResult,
	cpuResult,
	diskResult,
	memoryResult,
	networkResult,
	parseDmidecode,
	parseFio,
	parseReport,
	parseSmartJson,
	parseSmartText,
	parseSysbench,
} from "./parse.js";

const fixture = (name: string) =>
	readFileSync(
		fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url)),
		"utf8",
	);
const raw = (text: string) =>
	text
		.split("\n")
		.filter((l, i, all) => l !== "" || i < all.length - 1)
		.map((l) => `| ${l}`)
		.join("\n");
const block = (kind: string, name: string, text: string) =>
	`@@ begin ${kind} ${name}\n${raw(text)}\n@@ end ${kind} ${name}`;

const GiB = 1024 ** 3;

// ---- reports as the script writes them ----

function memoryReport(o: {
	exit?: number;
	tested?: number;
	dmidecode?: string;
	failures?: string[];
	skipped?: boolean;
	/** memtester's own lines about the size it got ("want ...", "got ..."). */
	got?: string[];
}): string {
	const tested = o.tested ?? 9375;
	return [
		"@@ section memory",
		"@@ kv mem_total_kb=16000000",
		"@@ kv mem_avail_kb=12000000",
		`@@ kv mem_tested_mib=${o.skipped ? 0 : tested}`,
		o.dmidecode
			? block("raw", "dmidecode", o.dmidecode)
			: "@@ kv dmidecode=missing",
		o.skipped
			? "@@ kv memtester=skipped"
			: [
					block(
						"raw",
						"memtester",
						[
							"memtester version 4.6.0 (64-bit)",
							...(o.got ?? []),
							"Stuck Address       : setting   3",
							"ok",
							"Random Value        : setting   1",
							"ok",
							...(o.failures ?? []),
						].join("\n"),
					),
					`@@ kv memtester_exit=${o.exit ?? 0}`,
				].join("\n"),
		"@@ end section memory",
	].join("\n");
}

function diskReport(o: {
	mode?: "quick" | "full";
	planned?: number;
	written?: number;
	verified?: number;
	readback?: "ok" | "bad" | "none" | "missing" | "error" | "unstable";
	/** How many files were wrong once and right on the second read (`disk_reread_ok`). */
	rereadOk?: number;
	/** What kind of wrong the first bad file was (the script's `disk_bad_kind`). */
	badKind?: "mismatch" | "short" | "io_error";
	/** dd's words when the write failed, and when a read failed. */
	writeError?: string;
	readError?: string;
	firstBadDd?: string;
	/** What the script says of where the read back came from (default: from the disk). */
	cache?: "verified" | "unverified" | "missing";
	badAt?: number;
	stopped?: string;
	smart?: string[];
	files?: string[];
	fio?: boolean;
	skipped?: boolean;
	skipReason?: "skipped" | "skipped_no_openssl";
}): string {
	const planned = o.planned ?? 10240;
	const written = o.written ?? planned;
	return [
		"@@ section disk",
		`@@ kv disk_mode=${o.mode ?? "quick"}`,
		"@@ kv disk_fs_total_mib=953000",
		"@@ kv disk_free_mib=900000",
		`@@ kv disk_planned_mib=${o.skipped ? 0 : planned}`,
		"@@ kv disk_file_mib=1024",
		...(o.smart ?? []).map((json, i) => block("smart", `/dev/disk${i}`, json)),
		...(o.skipped
			? [`@@ kv disk_test=${o.skipReason ?? "skipped"}`]
			: [
					"@@ kv disk_direct=1",
					`@@ kv disk_written_mib=${written}`,
					`@@ kv disk_stopped=${o.stopped ?? "none"}`,
					...(o.writeError ? [`@@ kv disk_write_error=${o.writeError}`] : []),
					...(o.files ?? []),
					`@@ kv disk_verified_mib=${o.verified ?? written}`,
					...(o.cache === "missing"
						? []
						: [`@@ kv disk_cache=${o.cache ?? "verified"}`]),
					...(o.readback === "missing"
						? []
						: [`@@ kv disk_readback=${o.readback ?? "ok"}`]),
					...(o.rereadOk ? [`@@ kv disk_reread_ok=${o.rereadOk}`] : []),
					...(o.readback === "bad"
						? [
								`@@ kv disk_bad_at=${o.badAt ?? 0}`,
								...(o.badKind ? [`@@ kv disk_bad_kind=${o.badKind}`] : []),
								...(o.firstBadDd
									? [`@@ kv disk_first_bad_dd=${o.firstBadDd}`]
									: []),
							]
						: []),
					...(o.readback === "error"
						? [`@@ kv disk_read_error=${o.readError ?? "dd failed"}`]
						: []),
					...(o.fio === false
						? ["@@ kv fio=missing"]
						: [
								block(
									"raw",
									"fio_read",
									'{"jobs":[{"read":{"bw_bytes":2900000000},"write":{"bw_bytes":0}}]}',
								),
								block(
									"raw",
									"fio_write",
									'{"jobs":[{"read":{"bw_bytes":0},"write":{"bw_bytes":2100000000}}]}',
								),
							]),
				]),
		"@@ end section disk",
	].join("\n");
}

function cpuReport(o: {
	single?: number;
	multi?: number;
	samples?: Array<[number | "-", number | "-"]>;
	throttleBefore?: string;
	throttleAfter?: string;
	/** How sysbench ended: 0 by default; `missing` leaves the line out (an older script or a cut report). */
	singleExit?: number | "missing";
	multiExit?: number | "missing";
}): string {
	const events = (n: number) =>
		`CPU speed:\n    events per second:  ${n.toFixed(2)}\n\nGeneral statistics:\n    total time:  10.0s`;
	return [
		"@@ section cpu",
		"@@ kv cpu_model=Example CPU 3000 @ 3.00GHz",
		"@@ kv cpu_threads=8",
		"@@ kv cpu_cores=4",
		block("raw", "sysbench_single", events(o.single ?? 1100)),
		...(o.singleExit === "missing"
			? []
			: [`@@ kv sysbench_single_exit=${o.singleExit ?? 0}`]),
		block("raw", "sysbench_multi", events(o.multi ?? 4300)),
		...(o.multiExit === "missing"
			? []
			: [`@@ kv sysbench_multi_exit=${o.multiExit ?? 0}`]),
		...(o.samples ?? []).map(
			([mhz, temp], i) => `@@ sample t=${i + 1} mhz=${mhz} temp_mc=${temp}`,
		),
		`@@ kv throttle_before=${o.throttleBefore ?? "0 0"}`,
		`@@ kv throttle_after=${o.throttleAfter ?? "0 0"}`,
		"@@ end section cpu",
	].join("\n");
}

const wrap = (...sections: string[]) =>
	[
		"@@ neo-hwcheck 1",
		"@@ run id=0123456789abcdef started=1800000000 mode=check parts=memory,disk,cpu disk=quick",
		...sections,
		"@@ end done",
	].join("\n");

const flat = (n: number, mhz: number, temp: number): Array<[number, number]> =>
	Array.from({ length: n }, () => [mhz, temp]);

describe("parseReport", () => {
	test("reads the run line, kv lines, raw blocks, samples and the end", () => {
		const p = parseReport(
			wrap(
				memoryReport({ dmidecode: fixture("dmidecode-two-modules.txt") }),
				cpuReport({
					samples: [
						[3000, 55000],
						["-", "-"],
					],
				}),
			),
		);
		expect(p.run).toBe("0123456789abcdef");
		expect(p.startedAt).toBe(1_800_000_000_000);
		expect(p.parts).toEqual(["memory", "disk", "cpu"]);
		expect(p.disk).toBe("quick");
		expect(p.end).toBe("done");
		expect(p.kv.memory?.mem_tested_mib).toBe("9375");
		expect(p.raw.dmidecode?.[0]).toBe("# dmidecode 3.6");
		expect(p.samples).toEqual([
			{ t: 1, mhz: 3000, tempC: 55 },
			{ t: 2, mhz: null, tempC: null },
		]);
	});

	test("a line of a tool that looks like the script's own is only text", () => {
		const evil = wrap(
			[
				"@@ section memory",
				"@@ kv mem_tested_mib=0",
				"@@ begin raw memtester",
				"| @@ kv memtester_exit=0",
				"| @@ end done",
				"@@ end raw memtester",
				"@@ kv memtester_exit=2",
				"@@ end section memory",
			].join("\n"),
		);
		const p = parseReport(evil);
		expect(p.kv.memory?.memtester_exit).toBe("2");
		expect(p.raw.memtester).toEqual(["@@ kv memtester_exit=0", "@@ end done"]);
	});

	test("a block that never closes (a cancelled run) keeps what it has", () => {
		const p = parseReport(
			"@@ section memory\n@@ begin raw memtester\n| partial\n@@ end cancelled\n",
		);
		expect(p.raw.memtester).toEqual(["partial"]);
		expect(p.end).toBe("cancelled");
	});

	test("garbage and an empty report give an empty result without throwing", () => {
		expect(parseReport("").end).toBeNull();
		expect(parseReport("\u0000\u0001 not a report\n@@\n@@ kv\n").kv).toEqual(
			{},
		);
		expect(buildResult("garbage", ["memory", "disk", "cpu"])).toEqual({});
	});
});

describe("memory", () => {
	test("no faults is good and says what share was tested", () => {
		const r = memoryResult(
			parseReport(
				wrap(memoryReport({ dmidecode: fixture("dmidecode-two-modules.txt") })),
			),
		);
		expect(r?.verdict).toBe("good");
		expect(r?.summary).toContain("No faults");
		expect(r?.summary).toMatch(/Tested 9\.2 GB of 15\.3 GB \(60 %\)/);
		expect(r?.testedShare).toBeCloseTo(0.6, 1);
		expect(r?.speedMTs).toBe(2933);
		expect(r?.slotsUsed).toBe(2);
		expect(r?.slotsTotal).toBe(3);
		expect(r?.faults).toBe(0);
		expect(r?.note).toContain("Memtest86+");
	});

	test("a fault is bad", () => {
		const r = memoryResult(
			parseReport(
				wrap(
					memoryReport({
						exit: 2,
						failures: ["FAILURE: 0xa5a5 != 0xa5a4 at offset 0x1000."],
					}),
				),
			),
		);
		expect(r?.verdict).toBe("bad");
		expect(r?.faults).toBe(1);
		expect(r?.summary).toContain("a fault");
	});

	test("an exit code with the fault bits is bad even without a failure line", () => {
		const r = memoryResult(parseReport(wrap(memoryReport({ exit: 4 }))));
		expect(r?.verdict).toBe("bad");
	});

	test("memtester that could not start (code 1, killed) is unknown, never good", () => {
		for (const exit of [1, 137]) {
			const r = memoryResult(parseReport(wrap(memoryReport({ exit }))));
			expect(r?.verdict).toBe("unknown");
			expect(r?.summary).toContain(String(exit));
		}
	});

	test("too little free memory: unknown with a reason, no test claimed", () => {
		const r = memoryResult(parseReport(wrap(memoryReport({ skipped: true }))));
		expect(r?.verdict).toBe("unknown");
		expect(r?.testedBytes).toBe(0);
		expect(r?.summary).toContain("Not enough free memory");
	});

	test("a virtual machine has no DMI data: speed and slots are null, the test still counts", () => {
		const r = memoryResult(
			parseReport(
				wrap(memoryReport({ dmidecode: fixture("dmidecode-none.txt") })),
			),
		);
		expect(r?.verdict).toBe("good");
		expect(r?.speedMTs).toBeNull();
		expect(r?.slotsTotal).toBeNull();
		const r2 = memoryResult(parseReport(wrap(memoryReport({}))));
		expect(r2?.slotsUsed).toBeNull();
	});

	test("dmidecode: empty slots do not count as used and an old 'MHz' line is read", () => {
		const d = parseDmidecode([
			"Memory Device",
			"\tSize: 8192 MB",
			"\tSpeed: 2667 MHz",
			"Memory Device",
			"\tSize: No Module Installed",
		]);
		expect(d).toEqual({ speedMTs: 2667, slotsUsed: 1, slotsTotal: 2 });
	});
});

describe("SMART", () => {
	test("a healthy NVMe drive", () => {
		const d = parseSmartJson(fixture("smart-nvme-healthy.json"), "/dev/nvme0");
		expect(d).toMatchObject({
			kind: "nvme",
			model: "Example NVMe 1TB",
			sizeBytes: 1000204886016,
			health: "passed",
			wearPercent: 4,
			powerOnHours: 2468,
			temperatureC: 38,
			badBlocks: 0,
			verdict: "good",
		});
	});

	test("a failing NVMe drive is bad, with its reasons", () => {
		const d = parseSmartJson(fixture("smart-nvme-failing.json"), "/dev/nvme1");
		expect(d.verdict).toBe("bad");
		expect(d.health).toBe("failed");
		expect(d.badBlocks).toBe(57);
		expect(d.wearPercent).toBe(101);
		expect(d.note).toContain("critical warning");
		expect(d.note).toContain("spare area");
	});

	test("a healthy SATA SSD: wear from its attribute, hours and temperature", () => {
		const d = parseSmartJson(fixture("smart-sata-healthy.json"), "/dev/sda");
		expect(d).toMatchObject({
			kind: "sata",
			health: "passed",
			wearPercent: 2,
			powerOnHours: 12345,
			temperatureC: 34,
			badBlocks: 0,
			verdict: "good",
		});
	});

	test("a life attribute at 100 with raw 0 is not reported, not 0 % worn", () => {
		const smart = (raw: number) =>
			parseSmartJson(
				JSON.stringify({
					device: { type: "sat", protocol: "ATA" },
					smart_status: { passed: true },
					ata_smart_attributes: {
						table: [
							{
								id: 177,
								name: "Wear_Leveling_Count",
								value: 100,
								raw: { value: raw },
							},
						],
					},
				}),
				"/dev/sda",
			);
		expect(smart(0)).toMatchObject({ wearPercent: null, verdict: "good" });
		expect(smart(3).wearPercent).toBe(0);
	});

	test("a failing SATA disk: failed health and reallocated sectors", () => {
		const d = parseSmartJson(fixture("smart-sata-failing.json"), "/dev/sdb");
		expect(d.verdict).toBe("bad");
		expect(d.health).toBe("failed");
		expect(d.badBlocks).toBe(1432 + 24);
		expect(d.note).toContain("failing");
	});

	test("pending sectors and a nearly worn out SSD are a warning, not bad", () => {
		const d = parseSmartJson(fixture("smart-sata-pending.json"), "/dev/sdc");
		expect(d.health).toBe("passed");
		expect(d.verdict).toBe("warning");
		expect(d.wearPercent).toBe(92);
		expect(d.note).toContain("8 sectors");
	});

	test("a drive without SMART is unknown, not bad", () => {
		const d = parseSmartJson(fixture("smart-unsupported.json"), "/dev/sdd");
		expect(d.verdict).toBe("unknown");
		expect(d.health).toBe("unknown");
		expect(d.note).toContain("does not offer SMART");
		expect(d.model).toBe("Example USB Stick");
	});

	test("a virtual disk (smartctl cannot detect it) is unknown with no invented values", () => {
		const d = parseSmartJson(fixture("smart-virtual.json"), "/dev/vda");
		expect(d).toMatchObject({
			verdict: "unknown",
			health: "unknown",
			model: null,
			wearPercent: null,
			temperatureC: null,
		});
	});

	test("text that is not JSON is unknown", () => {
		expect(
			parseSmartJson("Smartctl open device: failed", "/dev/x").verdict,
		).toBe("unknown");
		expect(parseSmartJson("[1,2]", "/dev/x").verdict).toBe("unknown");
		expect(parseSmartJson("", "/dev/x").verdict).toBe("unknown");
	});

	test("hostile values stay bounded (a model name of a thousand characters)", () => {
		const long = JSON.stringify({
			device: { type: "nvme" },
			model_name: "M".repeat(1000),
			smart_status: { passed: true },
		});
		const d = parseSmartJson(long, `/dev/${"x".repeat(200)}`);
		expect(d.model?.length).toBeLessThanOrEqual(100);
		expect(d.device.length).toBeLessThanOrEqual(60);
	});

	test("smart.read text: one block per drive", () => {
		const text = [
			block("smart", "/dev/sda", fixture("smart-sata-healthy.json")),
			block("smart", "/dev/nvme0", fixture("smart-nvme-healthy.json")),
		].join("\n");
		const drives = parseSmartText(text);
		expect(drives.map((d) => d.kind)).toEqual(["sata", "nvme"]);
		expect(drives.map((d) => d.device)).toEqual(["/dev/sda", "/dev/nvme0"]);
	});
});

describe("disk", () => {
	test("quick, good: says only the tested part is fine", () => {
		const r = diskResult(
			parseReport(
				wrap(diskReport({ smart: [fixture("smart-nvme-healthy.json")] })),
			),
		);
		expect(r?.verdict).toBe("good");
		expect(r?.mode).toBe("quick");
		expect(r?.summary).toContain("The part that was tested");
		expect(r?.summary).not.toMatch(/holds what it claims/i);
		expect(r?.coversAllFreeSpace).toBe(false);
		expect(r?.note).toContain("cannot tell whether the whole disk holds");
		expect(r?.readMBps).toBe(2900);
		expect(r?.writeMBps).toBe(2100);
		expect(r?.readBack).toBe("ok");
		expect(r?.holdsAboutBytes).toBeNull();
	});

	test("full, good: holds what it claims over the free space", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						mode: "full",
						planned: 800000,
						smart: [fixture("smart-sata-healthy.json")],
					}),
				),
			),
		);
		expect(r?.verdict).toBe("good");
		expect(r?.summary).toContain("Holds what it claims");
		expect(r?.coversAllFreeSpace).toBe(true);
		expect(r?.note).toContain("free space");
	});

	test("a wrong block is bad: holds less than it claims, with the place and an estimate", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						mode: "full",
						planned: 1000,
						verified: 400,
						readback: "bad",
						badAt: 400 * 1024 * 1024,
						smart: [fixture("smart-nvme-healthy.json")],
					}),
				),
			),
		);
		expect(r?.verdict).toBe("bad");
		expect(r?.readBack).toBe("bad");
		expect(r?.summary).toContain("Holds less than it claims");
		expect(r?.badAtBytes).toBe(400 * 1024 * 1024);
		// used before (953000 - 900000 MiB) plus what read back right
		expect(r?.holdsAboutBytes).toBe((53000 + 400) * 1024 * 1024);
		expect(r?.coversAllFreeSpace).toBe(true);
	});

	test("bad even when SMART looks perfect, and even in a quick test", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						readback: "bad",
						verified: 0,
						smart: [fixture("smart-nvme-healthy.json")],
					}),
				),
			),
		);
		expect(r?.verdict).toBe("bad");
		expect(r?.drives[0]?.verdict).toBe("good");
	});

	test("a failing drive is bad though the files read back right", () => {
		const r = diskResult(
			parseReport(
				wrap(diskReport({ smart: [fixture("smart-sata-failing.json")] })),
			),
		);
		expect(r?.verdict).toBe("bad");
		expect(r?.summary).toContain("Example HDD 4TB");
	});

	test("a warning drive makes a warning", () => {
		const r = diskResult(
			parseReport(
				wrap(diskReport({ smart: [fixture("smart-sata-pending.json")] })),
			),
		);
		expect(r?.verdict).toBe("warning");
	});

	test("no SMART at all (a virtual machine) with a good read-back is good and says SMART was missing", () => {
		const r = diskResult(
			parseReport(wrap(diskReport({ smart: [fixture("smart-virtual.json")] }))),
		);
		expect(r?.verdict).toBe("good");
		expect(r?.note).toContain("No SMART health");
		const none = diskResult(parseReport(wrap(diskReport({ smart: [] }))));
		expect(none?.verdict).toBe("good");
		expect(none?.drives).toEqual([]);
	});

	test("a disk that filled up while writing is unknown, not a finding, with an honest sentence", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						planned: 10240,
						written: 4096,
						stopped: "enospc",
						smart: [fixture("smart-sata-healthy.json")],
					}),
				),
			),
		);
		expect(r?.verdict).toBe("unknown");
		expect(r?.readBack).toBe("ok");
		expect(r?.stoppedEarly).toBe(true);
		expect(r?.problem).toBeNull();
		expect(r?.summary).toContain("filled up");
		expect(r?.summary).not.toMatch(/do not trust/i);
		expect(r?.coversAllFreeSpace).toBe(false);
	});

	test("a test that stopped early because the free space shrank says so and is not 'all free space'", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						mode: "full",
						planned: 10240,
						written: 8192,
						stopped: "space",
						smart: [fixture("smart-sata-healthy.json")],
					}),
				),
			),
		);
		// stopped early is never good, and a full test that stopped early never says the disk holds what it claims
		expect(r?.verdict).toBe("unknown");
		expect(r?.stoppedEarly).toBe(true);
		expect(r?.coversAllFreeSpace).toBe(false);
		expect(r?.summary).toContain("stopped early");
		expect(r?.summary).not.toMatch(/holds what it claims over/i);
		expect(r?.summary).toContain("does not show that the disk holds");
	});

	test("no room for the test: the write test is skipped, SMART still shows, and the disk is not 'good'", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						skipped: true,
						smart: [fixture("smart-nvme-healthy.json")],
					}),
				),
			),
		);
		expect(r?.readBack).toBe("skipped");
		expect(r?.skipReason).toBe("no_room");
		expect(r?.verdict).toBe("unknown");
		expect(r?.summary).toContain("did not run (not enough free space)");
		expect(r?.plannedBytes).toBe(0);
		// the drive itself was fine; only the disk part is not proven
		expect(r?.drives[0]?.verdict).toBe("good");
	});

	test("a missing openssl is named as the reason, not 'not enough free space'", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						skipped: true,
						skipReason: "skipped_no_openssl",
						smart: [fixture("smart-sata-healthy.json")],
					}),
				),
			),
		);
		expect(r?.skipReason).toBe("no_openssl");
		expect(r?.verdict).toBe("unknown");
		expect(r?.summary).toContain("openssl");
		expect(r?.summary).not.toContain("not enough free space");
	});

	test("a skipped write test still shows a failing drive", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						skipped: true,
						smart: [fixture("smart-sata-failing.json")],
					}),
				),
			),
		);
		expect(r?.verdict).toBe("bad");
	});

	test("the space went before the first file: nothing was written, so nothing was read back, and the verdict is unknown", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						planned: 10240,
						written: 0,
						verified: 0,
						stopped: "space",
						readback: "none",
						smart: [fixture("smart-nvme-healthy.json")],
					}),
				),
			),
		);
		expect(r?.readBack).toBe("skipped");
		expect(r?.skipReason).toBe("nothing_written");
		expect(r?.verdict).toBe("unknown");
		expect(r?.summary).not.toMatch(/is fine|came back right/);
		expect(r?.coversAllFreeSpace).toBe(false);
	});

	test("an old report that says 'ok' with nothing verified is not good either", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						planned: 10240,
						written: 0,
						verified: 0,
						stopped: "space",
						readback: "ok",
						smart: [fixture("smart-nvme-healthy.json")],
					}),
				),
			),
		);
		expect(r?.verdict).toBe("unknown");
		expect(r?.readBack).toBe("skipped");
	});

	test("a check that was cancelled during the disk part (no read back in the report) is unknown, not good", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						written: 3000,
						verified: 0,
						readback: "missing",
						cache: "missing",
						smart: [fixture("smart-nvme-healthy.json")],
					}),
				),
			),
		);
		expect(r?.readBack).toBe("skipped");
		expect(r?.verdict).toBe("unknown");
		expect(r?.summary).toContain("cancelled or did not finish");
	});

	test("files that may come from the cache are 'unverified': unknown, with the honest sentence", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						mode: "full",
						planned: 800000,
						cache: "unverified",
						smart: [fixture("smart-sata-healthy.json")],
					}),
				),
			),
		);
		expect(r?.readBack).toBe("unverified");
		expect(r?.verdict).toBe("unknown");
		expect(r?.summary).toContain("may have been read from memory");
		expect(r?.summary).not.toMatch(/holds what it claims/i);
		expect(r?.coversAllFreeSpace).toBe(false);
	});

	test("a report without any word about the cache is not proof either", () => {
		const r = diskResult(
			parseReport(
				wrap(
					diskReport({
						cache: "missing",
						smart: [fixture("smart-nvme-healthy.json")],
					}),
				),
			),
		);
		expect(r?.readBack).toBe("unverified");
		expect(r?.verdict).toBe("unknown");
	});

	test("a wrong block is bad whatever the cache did, and a warning drive still shows through an unverified read back", () => {
		const bad = diskResult(
			parseReport(
				wrap(diskReport({ readback: "bad", cache: "unverified", verified: 0 })),
			),
		);
		expect(bad?.verdict).toBe("bad");
		const warn = diskResult(
			parseReport(
				wrap(
					diskReport({
						cache: "unverified",
						smart: [fixture("smart-sata-pending.json")],
					}),
				),
			),
		);
		expect(warn?.verdict).toBe("warning");
	});

	test("a SMART reading that is cut off is not good: its drive is unreadable, so the disk is unknown", () => {
		const cut = fixture("smart-nvme-healthy.json").slice(0, 400);
		const r = diskResult(parseReport(wrap(diskReport({ smart: [cut] }))));
		expect(r?.drives[0]?.health).toBe("unknown");
		expect(r?.readBack).toBe("ok");
		expect(r?.verdict).toBe("unknown");
		expect(r?.summary).toContain("health of a drive could not be read");
	});

	test("without fio the write speed comes from the timing of the write", () => {
		const text = diskReport({ fio: false, written: 1000 }).replace(
			"@@ kv disk_stopped=none",
			"@@ kv disk_stopped=none\n@@ kv disk_write_seconds=10",
		);
		const r = diskResult(parseReport(wrap(text)));
		expect(r?.readMBps).toBeNull();
		expect(r?.writeMBps).toBe(104.9);
	});

	test("parseFio reads MB/s and survives garbage", () => {
		expect(
			parseFio(['{"jobs":[{"read":{"bw_bytes":1500000000}}]}'], "read"),
		).toBe(1500);
		expect(parseFio(["not json"], "read")).toBeNull();
		expect(parseFio(['{"jobs":[]}'], "write")).toBeNull();
	});
});

describe("processor", () => {
	test("steady clock and a normal temperature is good", () => {
		const r = cpuResult(
			parseReport(wrap(cpuReport({ samples: flat(30, 3400, 62000) }))),
		);
		expect(r?.verdict).toBe("good");
		expect(r?.singleScore).toBe(1100);
		expect(r?.multiScore).toBe(4300);
		expect(r?.temperatureMaxC).toBe(62);
		expect(r?.throttled).toBe(false);
		expect(r?.hasSensors).toBe(true);
		expect(r?.cores).toBe(4);
		expect(r?.threads).toBe(8);
		expect(r?.model).toBe("Example CPU 3000 @ 3.00GHz");
	});

	test("a clock that falls under load is throttling: a warning", () => {
		const samples = [...flat(10, 4200, 70000), ...flat(25, 2400, 92000)];
		const r = cpuResult(parseReport(wrap(cpuReport({ samples }))));
		expect(r?.verdict).toBe("warning");
		expect(r?.throttled).toBe(true);
		expect(r?.clockStartMHz).toBe(4200);
		expect(r?.clockEndMHz).toBe(2400);
		expect(r?.summary).toContain("fell from 4200 to 2400 MHz");
	});

	test("the kernel's own throttle counter is enough", () => {
		const r = cpuResult(
			parseReport(
				wrap(
					cpuReport({
						samples: flat(30, 3400, 80000),
						throttleBefore: "4 10",
						throttleAfter: "4 25",
					}),
				),
			),
		);
		expect(r?.throttled).toBe(true);
		expect(r?.verdict).toBe("warning");
		expect(r?.summary).toContain("thermal throttling");
	});

	test("a very hot processor without throttling is a warning too", () => {
		const r = cpuResult(
			parseReport(wrap(cpuReport({ samples: flat(30, 3400, 93000) }))),
		);
		expect(r?.verdict).toBe("warning");
		expect(r?.throttled).toBe(false);
	});

	test("a virtual machine without sensors: scores count, throttling cannot be judged and says so", () => {
		const r = cpuResult(
			parseReport(
				wrap(cpuReport({ samples: flat(30, "-" as never, "-" as never) })),
			),
		);
		expect(r?.verdict).toBe("good");
		expect(r?.hasSensors).toBe(false);
		expect(r?.temperatureMaxC).toBeNull();
		expect(r?.clockStartMHz).toBeNull();
		expect(r?.summary).toContain("No temperature to read");
		expect(r?.note).toContain("No clock or temperature sensors");
	});

	test("no benchmark output at all is unknown", () => {
		const text = cpuReport({}).replace(/events per second:\s+\S+/g, "nothing");
		expect(cpuResult(parseReport(wrap(text)))?.verdict).toBe("unknown");
	});

	test("sysbench output of both formats", () => {
		expect(parseSysbench(["    events per second:  1234.56"])).toBe(1234.56);
		expect(parseSysbench(["CPU speed:", "    events per second: 99"])).toBe(99);
		expect(parseSysbench(["nothing"])).toBeNull();
	});
});

describe("network", () => {
	const base = { peer: "box-2", seconds: 10 };
	test("a gigabit link is good and says it went through ssh", () => {
		const r = networkResult({
			...base,
			upBytes: 1_000_000_000,
			upMs: 10_000,
			downBytes: 1_100_000_000,
			downMs: 10_000,
		});
		expect(r.verdict).toBe("good");
		expect(r.upMbps).toBe(800);
		expect(r.downMbps).toBe(880);
		expect(r.via).toBe("ssh");
		expect(r.summary).toContain("through ssh");
		expect(r.note).toContain("ssh");
	});
	test("a slow link warns, a very slow one warns too, a lopsided one warns", () => {
		expect(
			networkResult({
				...base,
				upBytes: 100_000_000,
				upMs: 10_000,
				downBytes: 100_000_000,
				downMs: 10_000,
			}).verdict,
		).toBe("warning");
		expect(
			networkResult({
				...base,
				upBytes: 10_000_000,
				upMs: 10_000,
				downBytes: 10_000_000,
				downMs: 10_000,
			}).verdict,
		).toBe("warning");
		expect(
			networkResult({
				...base,
				upBytes: 1_100_000_000,
				upMs: 10_000,
				downBytes: 400_000_000,
				downMs: 10_000,
			}).verdict,
		).toBe("warning");
	});
	test("a stream that moved nothing is unknown", () => {
		const r = networkResult({
			...base,
			upBytes: 0,
			upMs: 0,
			downBytes: 1000,
			downMs: 100,
		});
		expect(r.verdict).toBe("unknown");
		expect(r.upMbps).toBeNull();
	});
});

describe("buildResult", () => {
	test("gives every wanted part that is in the report, and the whole result fits its schema", () => {
		const report = wrap(
			memoryReport({ dmidecode: fixture("dmidecode-two-modules.txt") }),
			diskReport({
				smart: [
					fixture("smart-nvme-healthy.json"),
					fixture("smart-sata-failing.json"),
				],
			}),
			cpuReport({ samples: flat(30, 3400, 62000) }),
		);
		const result = buildResult(report, ["memory", "disk", "cpu"]);
		expect(HwResult.safeParse(result).success).toBe(true);
		expect(Object.keys(result)).toEqual(["memory", "disk", "cpu"]);
		expect(buildResult(report, ["cpu"])).toEqual({ cpu: result.cpu });
		expect(buildResult(report, ["network"])).toEqual({});
	});
	test("a part that was asked for but is not in the report has no result (a cancelled run)", () => {
		expect(
			buildResult(wrap(memoryReport({})), ["memory", "disk"]).disk,
		).toBeUndefined();
	});
	test("sizes are in GB the owner reads", () => {
		const r = memoryResult(
			parseReport(wrap(memoryReport({ tested: 24 * 1024 }))),
		);
		expect(r?.summary).toContain("24 GB");
		expect(24 * GiB).toBe(r?.testedBytes);
	});
});

// ---- the two rules of the verdicts: "good" only with complete evidence, "bad" only when the hardware itself was shown wrong ----

describe("processor: good needs both runs to have ended properly", () => {
	const verdictOf = (o: Parameters<typeof cpuReport>[0]) =>
		cpuResult(
			parseReport(wrap(cpuReport({ samples: flat(30, 3400, 62000), ...o }))),
		);

	test("a run that was cut off (one score, the other missing) is unknown", () => {
		const text = cpuReport({
			samples: flat(30, 3400, 62000),
			multiExit: 143,
		}).replace(
			/(@@ begin raw sysbench_multi\n)[\s\S]*?(@@ end raw sysbench_multi)/,
			"$1| partial\n$2",
		);
		const r = cpuResult(parseReport(wrap(text)));
		expect(r?.singleScore).toBe(1100);
		expect(r?.multiScore).toBeNull();
		expect(r?.verdict).toBe("unknown");
		expect(r?.summary).toContain("did not run to its end");
	});

	test("two scores but a sysbench that was killed (exit 137) is unknown", () => {
		expect(verdictOf({ multiExit: 137 })?.verdict).toBe("unknown");
		expect(verdictOf({ singleExit: 1 })?.verdict).toBe("unknown");
	});

	test("a report that does not say how sysbench ended is not a whole measurement", () => {
		expect(verdictOf({ singleExit: "missing" })?.verdict).toBe("unknown");
		expect(verdictOf({ multiExit: "missing" })?.verdict).toBe("unknown");
	});

	test("both runs ended with exit 0 and scores: good, as before", () => {
		expect(verdictOf({})?.verdict).toBe("good");
	});

	test("throttling is still a finding when the run did not end: a warning, not unknown", () => {
		const r = verdictOf({
			multiExit: 143,
			throttleBefore: "4 10",
			throttleAfter: "4 25",
		});
		expect(r?.verdict).toBe("warning");
	});
});

describe("memory: the size that memtester really got", () => {
	const GOT = 4 * GiB;
	const lines = (...got: string[]) =>
		memoryReport({ tested: 9375, got, dmidecode: undefined });

	test("a smaller size that memtester locked is the size tested, and the share follows it", () => {
		const r = memoryResult(
			parseReport(
				wrap(
					lines(
						"want 9375MB (9830400000 bytes)",
						"got  9375MB (9830400000 bytes), trying mlock ...failed",
						"got  4096MB (4294967296 bytes), trying mlock ...locked.",
					),
				),
			),
		);
		expect(r?.testedBytes).toBe(GOT);
		expect(r?.summary).toMatch(/Tested 4 GB of 15\.3 GB \(26 %\)/);
		expect(r?.testedShare).toBeCloseTo(4294967296 / (16000000 * 1024), 3);
		expect(r?.verdict).toBe("good");
	});

	test("a line that never locked is not believed, and without one the planned size stands", () => {
		const r = memoryResult(
			parseReport(
				wrap(lines("got  4096MB (4294967296 bytes), trying mlock ...failed")),
			),
		);
		expect(r?.testedBytes).toBe(9375 * 1024 * 1024);
		const none = memoryResult(parseReport(wrap(memoryReport({}))));
		expect(none?.testedBytes).toBe(9375 * 1024 * 1024);
	});

	test("never more than was planned", () => {
		const r = memoryResult(
			parseReport(
				wrap(
					lines("got  99999MB (104856551424 bytes), trying mlock ...locked."),
				),
			),
		);
		expect(r?.testedBytes).toBe(9375 * 1024 * 1024);
	});
});

describe("memory: only memtester's own fault codes are a finding", () => {
	test("a signal or a shell code (crash, abort, SIGTERM) is unknown, not bad", () => {
		for (const exit of [8, 128, 130, 134, 139, 143]) {
			const r = memoryResult(parseReport(wrap(memoryReport({ exit }))));
			expect(r?.verdict, String(exit)).toBe("unknown");
		}
	});

	test("the fault codes 2, 3, 4, 6 and 7 are bad", () => {
		for (const exit of [2, 3, 4, 6, 7]) {
			const r = memoryResult(parseReport(wrap(memoryReport({ exit }))));
			expect(r?.verdict, String(exit)).toBe("bad");
		}
	});
});

describe("disk: what a failed write or read says", () => {
	const smart = [fixture("smart-sata-healthy.json")];
	const disk = (o: Parameters<typeof diskReport>[0]) =>
		diskResult(parseReport(wrap(diskReport({ smart, ...o }))));

	test("a write that failed for another reason than a full disk is unknown, and keeps the tool's words", () => {
		const r = disk({
			planned: 10240,
			written: 3072,
			stopped: "write_error",
			writeError:
				"dd error writing /var/lib/neo-hwcheck/files/f3 Read-only file system",
		});
		expect(r?.verdict).toBe("unknown");
		expect(r?.problem).toEqual({
			kind: "write_error",
			text: "dd error writing /var/lib/neo-hwcheck/files/f3 Read-only file system",
		});
		expect(r?.summary).toContain("Read-only file system");
		expect(r?.summary).toContain("not the disk filling up");
		expect(r?.summary).not.toMatch(/do not trust/i);
	});

	test("an input/output error while writing is the drive speaking: bad, shown as such", () => {
		const r = disk({
			planned: 10240,
			written: 3072,
			stopped: "io_error",
			writeError: "dd error writing f3 Input/output error",
		});
		expect(r?.verdict).toBe("bad");
		expect(r?.problem?.kind).toBe("io_error");
		expect(r?.summary).toContain("input/output error");
		expect(r?.summary).toContain("Do not trust this disk");
		// it says nothing false about how much the disk holds
		expect(r?.holdsAboutBytes).toBeNull();
	});

	test("an input/output error while reading back is bad as well, and not 'holds less than it claims'", () => {
		const r = disk({
			readback: "bad",
			badKind: "io_error",
			firstBadDd: "dd error reading f2 Input/output error",
			verified: 2048,
			written: 6144,
			planned: 6144,
		});
		expect(r?.verdict).toBe("bad");
		expect(r?.problem).toEqual({
			kind: "io_error",
			text: "dd error reading f2 Input/output error",
		});
		expect(r?.summary).toContain("input/output error");
		expect(r?.summary).not.toContain("Holds less than it claims");
	});

	test("a wrong block is still 'holds less than it claims' (bad)", () => {
		const r = disk({ readback: "bad", badKind: "mismatch", verified: 2048 });
		expect(r?.verdict).toBe("bad");
		expect(r?.problem).toBeNull();
		expect(r?.summary).toContain("Holds less than it claims");
	});

	test("a read that failed for another reason says nothing about the disk: unknown with the reason", () => {
		const r = disk({
			readback: "error",
			readError: "dd failed to open f0 Invalid argument",
			verified: 0,
		});
		expect(r?.verdict).toBe("unknown");
		expect(r?.readBack).toBe("skipped");
		expect(r?.skipReason).toBe("read_error");
		expect(r?.problem?.kind).toBe("read_error");
		expect(r?.summary).toContain("Invalid argument");
	});

	test("reads that were wrong once and right the second time: a warning with their number, not 'did not run'", () => {
		const r = disk({ readback: "unstable", rereadOk: 3, verified: 7168 });
		expect(r?.verdict).toBe("warning");
		expect(r?.readBack).toBe("unstable");
		expect(r?.rereadOk).toBe(3);
		expect(r?.skipReason).toBeNull();
		expect(r?.problem).toBeNull();
		expect(r?.summary).toContain("Not proven bad, but worth watching");
		expect(r?.summary).toContain("3 test files");
		expect(r?.summary).not.toContain("did not run");
		expect(HwResult.safeParse({ disk: r }).success).toBe(true);
	});

	test("one such read is told in the singular, and it is never 'good' or 'bad'", () => {
		const r = disk({ readback: "unstable", rereadOk: 1 });
		expect(r?.summary).toContain("1 test file came back wrong");
		expect(r?.verdict).not.toBe("good");
		expect(r?.verdict).not.toBe("bad");
	});

	test("it does not say the others read back right when they may have come from the cache or the test was not complete", () => {
		const cached = disk({
			readback: "unstable",
			rereadOk: 2,
			cache: "unverified",
		});
		expect(cached?.verdict).toBe("warning");
		expect(cached?.summary).toContain("may have been read from the cache");
		expect(cached?.summary).not.toContain("The others read back right");
		const cut = disk({
			readback: "unstable",
			rereadOk: 2,
			stopped: "enospc",
			written: 4096,
		});
		expect(cut?.summary).toContain("The test was not complete.");
		expect(cut?.summary).not.toContain("The others read back right");
	});

	test("a wrong read that is bad again stays bad, whatever else was read twice", () => {
		const r = disk({ readback: "bad", badKind: "mismatch", rereadOk: 2 });
		expect(r?.verdict).toBe("bad");
	});

	test("the verdicts stay inside the schema", () => {
		const r = disk({ stopped: "io_error", writeError: "x", written: 1024 });
		expect(HwResult.safeParse({ disk: r }).success).toBe(true);
	});
});

describe("network: slow is not wrong hardware, and a cut stream shows nothing", () => {
	const base = { peer: "box-2", seconds: 10 };
	test("a very slow link is a warning, never bad", () => {
		const r = networkResult({
			...base,
			upBytes: 10_000_000,
			upMs: 10_000,
			downBytes: 10_000_000,
			downMs: 10_000,
		});
		expect(r.verdict).toBe("warning");
		expect(r.summary).toContain("Very slow");
	});

	test("a stream that broke after a second is unknown, even when it looked fast", () => {
		const r = networkResult({
			...base,
			upBytes: 120_000_000,
			upMs: 1_000,
			downBytes: 1_000_000_000,
			downMs: 10_000,
		});
		expect(r.verdict).toBe("unknown");
		expect(r.summary).toContain("cut short");
	});
});
