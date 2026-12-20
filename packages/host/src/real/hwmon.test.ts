import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
	cleanLabel,
	deepestIdle,
	MAX_DISKS,
	MAX_MOUNTS,
	MAX_THREADS,
	parseCpuFreqMhz,
	parseCpuidle,
	parseCpuModel,
	parseCpuStat,
	parseDiskstats,
	parseFileNr,
	parseHwmon,
	parseMeminfoDirty,
	parseMountstats,
	parseNumberFile,
	parsePstateFacts,
	parseSnmpTcp,
	parseThreadSiblings,
	parseVmstat,
	seriesName,
	toCount,
} from "./hwmon.js";
import { MINI_PC } from "./hwmon-fixture.js";

const fixture = (path: string): string =>
	readFileSync(join(MINI_PC, path), "utf8");

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/;

const GARBAGE = [
	"",
	"\0\0\0",
	"not a proc file\n\n\nfoo bar baz",
	"cpu0\ncpu1 x y z\n",
	"\u{1F600}".repeat(1000),
	"9".repeat(100_000),
];

describe("toCount and cleanLabel", () => {
	test("a count is a plain decimal of at most 18 digits", () => {
		expect(toCount("42\n")).toBe(42);
		for (const bad of [
			null,
			undefined,
			"",
			"-1",
			"1.5",
			"0x10",
			"1e3",
			"1".repeat(19),
		])
			expect(toCount(bad)).toBeNull();
	});

	test("a label loses control characters and is cut", () => {
		expect(cleanLabel("a\nb\u0000c\u001b[31m")).toBe("a b c [31m");
		expect(cleanLabel("x".repeat(500), 10)).toBe("x".repeat(10));
	});
});

describe("parseCpuStat", () => {
	test("reads one entry per thread from the mini PC /proc/stat", () => {
		const threads = parseCpuStat(fixture("proc/stat"));
		expect(threads.map((t) => t.id)).toEqual([
			0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
		]);
		// cpu0 26897713 3246 3024809 49208978 329429 0 229579 0 25402264 0
		expect(threads[0]).toEqual({
			id: 0,
			busy: 26897713 + 3246 + 3024809 + 0 + 229579 + 0,
			total: 26897713 + 3246 + 3024809 + 49208978 + 329429 + 0 + 229579 + 0,
		});
	});

	test("busy is total minus idle and iowait, guest columns are not added", () => {
		const [t] = parseCpuStat("cpu0 100 10 50 800 40 5 5 3 700 200\n");
		expect(t).toBeDefined();
		expect(t?.total).toBe(100 + 10 + 50 + 800 + 40 + 5 + 5 + 3);
		expect(t?.busy).toBe((t?.total ?? 0) - 800 - 40);
	});

	test("a thread line with fewer fields still parses (an old kernel with 4 columns)", () => {
		expect(parseCpuStat("cpu0 10 0 5 85\n")).toEqual([
			{ id: 0, busy: 15, total: 100 },
		]);
	});

	test("ignores the aggregate cpu line and non-cpu lines", () => {
		const out = parseCpuStat(
			"cpu  1 2 3 4\ncpuinfo 1 2 3 4\nintr 5\ncpu3 1 1 1 1\n",
		);
		expect(out.map((t) => t.id)).toEqual([3]);
	});

	test("a non-numeric field drops that line only", () => {
		const out = parseCpuStat("cpu0 1 2 x 4\ncpu1 1 2 3 4\ncpu2 1 2 3 -4\n");
		expect(out.map((t) => t.id)).toEqual([1]);
	});

	test("more than 256 threads are cut", () => {
		const text = Array.from({ length: 300 }, (_, i) => `cpu${i} 1 1 1 1`).join(
			"\n",
		);
		expect(parseCpuStat(text)).toHaveLength(MAX_THREADS);
	});

	test.each(GARBAGE.map((g) => [g.slice(0, 20), g]))(
		"garbage gives an empty list and never throws: %j",
		(_l, g) => {
			expect(parseCpuStat(g)).toEqual([]);
		},
	);

	test("null gives an empty list", () => {
		expect(parseCpuStat(null)).toEqual([]);
	});
});

describe("parseCpuFreqMhz", () => {
	test("kHz to MHz", () => {
		expect(parseCpuFreqMhz("3246315\n")).toBeCloseTo(3246.315);
		expect(
			parseCpuFreqMhz(
				fixture("sys/devices/system/cpu/cpu5/cpufreq/scaling_cur_freq"),
			),
		).toBeCloseTo(1920.717);
	});

	test("garbage and empty give null", () => {
		for (const bad of [null, "", "abc", "-5", "1.5"])
			expect(parseCpuFreqMhz(bad)).toBeNull();
	});
});

describe("parseHwmon", () => {
	const dir = (path: string): ReadonlyMap<string, string> => {
		const files = new Map<string, string>();
		const base = join(MINI_PC, path);
		for (const entry of readdirSync(base, { withFileTypes: true }))
			if (entry.isFile())
				files.set(entry.name, readFileSync(join(base, entry.name), "utf8"));
		return files;
	};

	test("picks k10temp Tctl from the mini PC fixture", () => {
		const chip = parseHwmon("k10temp\n", dir("sys/class/hwmon/hwmon0"));
		expect(chip?.chip).toBe("k10temp");
		expect(chip?.temps).toEqual([
			{ index: 1, label: "Tctl", celsius: 55.75, highCelsius: null },
		]);
		expect(chip?.freqs).toEqual([]);
	});

	test("picks amdgpu temp1, freq1 (Hz), power1 PPT (microwatts), in0 and in1", () => {
		const chip = parseHwmon("amdgpu\n", dir("sys/class/hwmon/hwmon1"));
		expect(chip?.temps).toEqual([
			{ index: 1, label: "edge", celsius: 44, highCelsius: null },
		]);
		expect(chip?.freqs).toEqual([{ index: 1, label: "sclk", mhz: 400 }]);
		expect(chip?.powers).toEqual([{ index: 1, label: "PPT", watts: 17 }]);
		expect(chip?.volts).toEqual([
			{ index: 0, label: "vddgfx", volts: 1.349 },
			{ index: 1, label: "vddnb", volts: 0.787 },
		]);
	});

	test("a chip with no name file is skipped", () => {
		expect(parseHwmon(null, new Map([["temp1_input", "1000"]]))).toBeNull();
		expect(parseHwmon("  \n", new Map([["temp1_input", "1000"]]))).toBeNull();
	});

	test("a reading with no label has a null label, a value that is not a number is left out", () => {
		const chip = parseHwmon(
			"x",
			new Map([
				["temp1_input", "40000"],
				["temp2_input", "hot"],
				["power1_input", "-5"],
			]),
		);
		expect(chip?.temps).toEqual([
			{ index: 1, label: null, celsius: 40, highCelsius: null },
		]);
		expect(chip?.powers).toEqual([]);
	});

	test("power*_average stands in when there is no power*_input, and the input wins when both are there", () => {
		const only = parseHwmon(
			"amdgpu",
			new Map([
				["power1_average", "9000000"],
				["power1_label", "PPT"],
			]),
		);
		expect(only?.powers).toEqual([{ index: 1, label: "PPT", watts: 9 }]);
		const both = parseHwmon(
			"amdgpu",
			new Map([
				["power1_average", "9000000"],
				["power1_input", "12000000"],
				["power2_average", "3000000"],
			]),
		);
		expect(both?.powers).toEqual([
			{ index: 1, label: null, watts: 12 },
			{ index: 2, label: null, watts: 3 },
		]);
	});

	test("a temperature below zero stays below zero", () => {
		const chip = parseHwmon("x", new Map([["temp1_input", "-5500"]]));
		expect(chip?.temps[0]?.celsius).toBe(-5.5);
	});

	test("temp max and crit become highCelsius (max first)", () => {
		const chip = parseHwmon(
			"coretemp",
			new Map([
				["temp1_input", "50000"],
				["temp1_max", "80000"],
				["temp1_crit", "100000"],
				["temp2_input", "51000"],
				["temp2_crit", "99000"],
			]),
		);
		expect(chip?.temps.map((t) => t.highCelsius)).toEqual([80, 99]);
	});

	test("a hostile label is cleaned", () => {
		const chip = parseHwmon(
			"x",
			new Map([
				["temp1_input", "1000"],
				["temp1_label", "a\nb\u0000".repeat(50)],
			]),
		);
		expect(chip?.temps[0]?.label?.length).toBeLessThanOrEqual(80);
		expect(CONTROL.test(chip?.temps[0]?.label ?? "")).toBe(false);
	});

	test("never more than 32 readings of a kind", () => {
		const files = new Map<string, string>();
		for (let i = 0; i < 100; i += 1) files.set(`temp${i}_input`, "1000");
		expect(parseHwmon("x", files)?.temps).toHaveLength(32);
	});
});

describe("parseCpuidle", () => {
	const states = (cpu: number) =>
		[0, 1, 2, 3].map((index) => ({
			index,
			name: fixture(
				`sys/devices/system/cpu/cpu${cpu}/cpuidle/state${index}/name`,
			),
			time: fixture(
				`sys/devices/system/cpu/cpu${cpu}/cpuidle/state${index}/time`,
			),
		}));

	test("state names and microsecond times of cpu0 on the mini PC", () => {
		const parsed = parseCpuidle(states(0));
		expect(parsed.map((s) => s.name)).toEqual(["POLL", "C1", "C2", "C3"]);
		expect(parsed[0]?.timeUs).toBe(19469382);
		expect(parsed[3]?.timeUs).toBe(344555286827);
	});

	test("the deepest state is the one with the highest index", () => {
		expect(deepestIdle(parseCpuidle(states(0)))?.name).toBe("C3");
		expect(
			deepestIdle(
				parseCpuidle([
					{ index: 2, name: "C2", time: "5" },
					{ index: 0, name: "POLL", time: "1" },
				]),
			)?.name,
		).toBe("C2");
		expect(deepestIdle([])).toBeNull();
	});

	test("states with garbage times are dropped", () => {
		const parsed = parseCpuidle([
			{ index: 0, name: "POLL", time: "10" },
			{ index: 1, name: "C1", time: "x" },
			{ index: 2, name: null, time: "5" },
			{ index: -1, name: "bad", time: "5" },
		]);
		expect(parsed.map((s) => s.name)).toEqual(["POLL", "C2"]);
	});
});

describe("parseVmstat", () => {
	test("pswpin, pswpout, pgmajfault, oom_kill from the mini PC", () => {
		expect(parseVmstat(fixture("proc/vmstat"))).toEqual({
			swapIn: 20741633,
			swapOut: 22138059,
			majFault: 12977448,
			oomKills: 0,
		});
	});

	test("missing keys are null", () => {
		expect(parseVmstat("pswpin 5\n")).toEqual({
			swapIn: 5,
			swapOut: null,
			majFault: null,
			oomKills: null,
		});
	});

	test.each(GARBAGE.map((g) => [g.slice(0, 20), g]))(
		"garbage gives all null: %j",
		(_l, g) => {
			expect(parseVmstat(g)).toEqual({
				swapIn: null,
				swapOut: null,
				majFault: null,
				oomKills: null,
			});
		},
	);

	test("zswpin is not pswpin", () => {
		expect(parseVmstat("zswpin 9\nthp_swpout 4\n").swapIn).toBeNull();
	});
});

describe("parseMeminfoDirty", () => {
	test("Dirty in kB becomes bytes", () => {
		expect(
			parseMeminfoDirty("MemTotal: 1 kB\nDirty:               252 kB\n"),
		).toBe(252 * 1024);
		expect(parseMeminfoDirty(fixture("proc/meminfo"))).not.toBeNull();
	});

	test("a missing line is null", () => {
		expect(parseMeminfoDirty("MemTotal: 1 kB\n")).toBeNull();
		expect(parseMeminfoDirty(null)).toBeNull();
	});
});

describe("parseDiskstats", () => {
	test("sda of the mini PC with counters", () => {
		expect(parseDiskstats(fixture("proc/diskstats"))).toEqual([
			{
				name: "sda",
				readBytes: 2366190379 * 512,
				writeBytes: 5550910338 * 512,
				ios: 45663481 + 101273539,
				busyMs: 30136912,
			},
		]);
	});

	const line = (name: string) =>
		`   8       0 ${name} 10 0 20 0 30 0 40 0 0 50 0 0 0 0 0 0 0`;

	test.each(["sda1", "nvme0n1p2", "mmcblk0p1", "vda3", "xvda1", "sdaa12"])(
		"partition %s is skipped",
		(name) => {
			expect(parseDiskstats(line(name))).toEqual([]);
		},
	);

	test.each(["sda", "nvme0n1", "mmcblk0", "vda", "dm-0", "md0"])(
		"whole device %s stays",
		(name) => {
			expect(parseDiskstats(line(name)).map((d) => d.name)).toEqual([name]);
		},
	);

	test("loop, ram, zram, sr and fd devices are skipped", () => {
		const text = ["loop0", "loop12", "ram0", "zram0", "sr0", "fd0", "nbd0"]
			.map(line)
			.join("\n");
		expect(parseDiskstats(text)).toEqual([]);
	});

	test("a short line and a garbage number are skipped", () => {
		expect(parseDiskstats("8 0 sda 1 2 3\n")).toEqual([]);
		expect(
			parseDiskstats("   8       0 sda x 0 20 0 30 0 40 0 0 50 0\n"),
		).toEqual([]);
	});

	test("a name with odd characters is skipped", () => {
		expect(parseDiskstats(line("sda;rm"))).toEqual([]);
	});

	test("at most 32 disks", () => {
		const text = Array.from({ length: 50 }, (_, i) => line(`dm-${i}`)).join(
			"\n",
		);
		expect(parseDiskstats(text)).toHaveLength(MAX_DISKS);
	});

	test("garbage gives an empty list", () => {
		for (const g of GARBAGE) expect(parseDiskstats(g)).toEqual([]);
	});
});

describe("parseMountstats", () => {
	test("the mini PC's four NFS mounts are two entries: docker, nas and neonotesnas share one superblock (identical counters) and are one line with all their mount points", () => {
		const mounts = parseMountstats(fixture("proc/self/mountstats"));
		expect(mounts.map((m) => m.mount)).toEqual([
			"/mnt/neo/docker",
			"/mnt/neo/movies",
		]);
		expect(mounts[1]).toMatchObject({
			readBytes: 705855309096,
			writeBytes: 0,
			also: [],
		});
		expect(mounts[0]).toMatchObject({
			readBytes: 149709195561,
			writeBytes: 115217732298,
			also: ["/mnt/neo/nas", "/var/lib/neonotesnas"],
		});
	});

	test("mounts with the same counters but a different age, options, events or connection are not grouped", () => {
		const block = (path: string, patch: Record<string, string> = {}) =>
			[
				`device a:${path} mounted on ${path} with fstype nfs statvers=1.1`,
				`\topts:\t${patch.opts ?? "rw,vers=3"}`,
				`\tage:\t${patch.age ?? "100"}`,
				`\tevents:\t${patch.events ?? "5 6 7"}`,
				`\tbytes:\t0 0 0 0 5 6 0 0`,
				`\txprt:\t${patch.xprt ?? "tcp 739 1 151 1 4 9 9"}`,
				"\tper-op statistics",
				"\t        READ: 10 10 0 0 0 0 40 0 0",
			].join("\n");
		const names = (...blocks: string[]) =>
			parseMountstats(blocks.join("\n")).map((m) => m.mount);
		expect(names(block("/a"), block("/b"))).toEqual(["/a"]);
		expect(names(block("/a"), block("/b", { age: "101" }))).toEqual([
			"/a",
			"/b",
		]);
		expect(names(block("/a"), block("/b", { opts: "rw,vers=4" }))).toEqual([
			"/a",
			"/b",
		]);
		expect(names(block("/a"), block("/b", { events: "5 6 8" }))).toEqual([
			"/a",
			"/b",
		]);
		expect(
			names(block("/a"), block("/b", { xprt: "tcp 740 1 151 1 4 9 9" })),
		).toEqual(["/a", "/b"]);
		// the idle part of xprt moves between two blocks of one read: still one superblock
		expect(
			names(block("/a"), block("/b", { xprt: "tcp 739 1 151 1 5 9 9" })),
		).toEqual(["/a"]);
	});

	test("a mount that has done nothing yet (all events zero) proves nothing and is not grouped by the superblock rule", () => {
		const block = (path: string) =>
			[
				`device a:${path} mounted on ${path} with fstype nfs statvers=1.1`,
				"\topts:\trw,vers=3",
				"\tage:\t100",
				"\tevents:\t0 0 0",
				"\tbytes:\t0 0 0 0 0 0 0 0",
				"\txprt:\ttcp 739 1 151 1 4 9 9",
			].join("\n");
		expect(
			parseMountstats([block("/a"), block("/b")].join("\n")).map(
				(m) => m.mount,
			),
		).toEqual(["/a", "/b"]);
	});

	test("per-op request count and round-trip time for GETATTR, READ and WRITE", () => {
		const movies = parseMountstats(fixture("proc/self/mountstats")).find(
			(m) => m.mount === "/mnt/neo/movies",
		);
		// GETATTR 5859 ops rtt 2346; READ 2393179 ops rtt 14552301; WRITE 0
		expect(movies?.requests).toBe(5859 + 2393179);
		expect(movies?.rttMs).toBe(2346 + 14552301);
	});

	test("autofs and non-NFS devices are skipped", () => {
		const text = [
			"device systemd-1 mounted on /mnt/neo/movies with fstype autofs",
			"device /dev/sda2 mounted on / with fstype ext4",
			"\tbytes:\t1 2 3 4 5 6 7 8",
		].join("\n");
		expect(parseMountstats(text)).toEqual([]);
	});

	test("nfs4 is accepted", () => {
		const text = [
			"device 192.0.2.5:/x mounted on /mnt/x with fstype nfs4 statvers=1.1",
			"\tbytes:\t1 2 3 4 5 6 7 8",
			"\tper-op statistics",
			"\t        READ: 10 10 0 0 0 0 40 0 0",
		].join("\n");
		expect(parseMountstats(text)).toEqual([
			{
				mount: "/mnt/x",
				readBytes: 5,
				writeBytes: 6,
				requests: 10,
				rttMs: 40,
				also: [],
			},
		]);
	});

	test("a mount with a missing bytes line is skipped, the others stay", () => {
		const text = [
			"device a:/1 mounted on /mnt/a with fstype nfs statvers=1.1",
			"\tage:\t5",
			"device a:/2 mounted on /mnt/b with fstype nfs statvers=1.1",
			"\tbytes:\t0 0 0 0 7 8 0 0",
		].join("\n");
		expect(parseMountstats(text).map((m) => m.mount)).toEqual(["/mnt/b"]);
	});

	test("a mount with no per-op lines has zero requests", () => {
		const text = [
			"device a:/1 mounted on /mnt/a with fstype nfs statvers=1.1",
			"\tbytes:\t0 0 0 0 7 8 0 0",
		].join("\n");
		expect(parseMountstats(text)[0]).toMatchObject({ requests: 0, rttMs: 0 });
	});

	test("at most 64 mounts", () => {
		const text = Array.from(
			{ length: 100 },
			(_, i) =>
				`device a:/${i} mounted on /mnt/m${i} with fstype nfs statvers=1.1\n\tbytes:\t0 0 0 0 1 1 0 0`,
		).join("\n");
		expect(parseMountstats(text)).toHaveLength(MAX_MOUNTS);
	});

	test("a mount point with control characters is cleaned and cut", () => {
		const text = `device a:/1 mounted on /mnt/a\u001b[2Jb with fstype nfs statvers=1.1\n\tbytes:\t0 0 0 0 1 1 0 0`;
		const [m] = parseMountstats(text);
		expect(CONTROL.test(m?.mount ?? "")).toBe(false);
		const long = `device a:/1 mounted on /${"x".repeat(1000)} with fstype nfs\n\tbytes:\t0 0 0 0 1 1 0 0`;
		expect(parseMountstats(long)[0]?.mount.length).toBeLessThanOrEqual(200);
	});

	test("the list is in path order whatever the kernel's order is", () => {
		const block = (path: string, bytes: number) =>
			`device a:${path} mounted on ${path} with fstype nfs statvers=1.1\n\tbytes:\t0 0 0 0 ${bytes} 1 0 0`;
		const forward = [block("/mnt/a/data", 1), block("/mnt/b/data", 2)];
		const reversed = [...forward].reverse();
		expect(parseMountstats(forward.join("\n")).map((m) => m.mount)).toEqual([
			"/mnt/a/data",
			"/mnt/b/data",
		]);
		expect(parseMountstats(reversed.join("\n"))).toEqual(
			parseMountstats(forward.join("\n")),
		);
	});

	test("a bind mount of an NFS mount (same device, same counters) is listed once, under the first path", () => {
		const text = [
			"device nas:/vol mounted on /srv/movies with fstype nfs4 statvers=1.1",
			"\tbytes:\t0 0 0 0 5 6 0 0",
			"device nas:/vol mounted on /mnt/movies with fstype nfs4 statvers=1.1",
			"\tbytes:\t0 0 0 0 5 6 0 0",
			"device nas:/other mounted on /mnt/other with fstype nfs4 statvers=1.1",
			"\tbytes:\t0 0 0 0 5 6 0 0",
		].join("\n");
		expect(parseMountstats(text).map((m) => m.mount)).toEqual([
			"/mnt/movies",
			"/mnt/other",
		]);
	});

	test("garbage gives an empty list", () => {
		for (const g of GARBAGE) expect(parseMountstats(g)).toEqual([]);
	});
});

describe("parseSnmpTcp", () => {
	test("RetransSegs, InErrs, CurrEstab of the mini PC", () => {
		expect(parseSnmpTcp(fixture("proc/net/snmp"))).toEqual({
			retransSegs: 161515,
			inErrs: 1465,
			currEstab: 6,
		});
	});

	test("the order is taken from the header line", () => {
		const text = "Tcp: CurrEstab InErrs RetransSegs\nTcp: 1 2 3\n";
		expect(parseSnmpTcp(text)).toEqual({
			retransSegs: 3,
			inErrs: 2,
			currEstab: 1,
		});
	});

	test("garbage gives nulls", () => {
		for (const g of [
			...GARBAGE,
			"Tcp: RetransSegs\n",
			"Tcp: RetransSegs\nTcp: x\n",
		])
			expect(parseSnmpTcp(g)).toEqual({
				retransSegs: null,
				inErrs: null,
				currEstab: null,
			});
	});
});

describe("single number files", () => {
	test("conntrack count", () => {
		expect(
			parseNumberFile(fixture("proc/sys/net/netfilter/nf_conntrack_count")),
		).toBe(148);
		expect(
			parseNumberFile(fixture("proc/sys/net/netfilter/nf_conntrack_max")),
		).toBe(262144);
	});

	test("file-nr takes the first field", () => {
		expect(parseFileNr(fixture("proc/sys/fs/file-nr"))).toBe(2688);
	});

	test("garbage gives null", () => {
		for (const g of ["", "x", "-1", null]) {
			expect(parseNumberFile(g)).toBeNull();
			expect(parseFileNr(g)).toBeNull();
		}
	});
});

describe("parseThreadSiblings", () => {
	test("0-1, 6,7 and 0-2,4 forms", () => {
		expect(parseThreadSiblings("0-1\n")).toEqual([0, 1]);
		expect(parseThreadSiblings("6,7")).toEqual([6, 7]);
		expect(parseThreadSiblings("0-2,4")).toEqual([0, 1, 2, 4]);
		expect(parseThreadSiblings("3")).toEqual([3]);
		expect(
			parseThreadSiblings(
				fixture("sys/devices/system/cpu/cpu7/topology/thread_siblings_list"),
			),
		).toEqual([6, 7]);
	});

	test("garbage gives null", () => {
		for (const g of [
			null,
			"",
			"a-b",
			"1-",
			"-1",
			"3-1",
			"1,,2",
			"1 2",
			"0x1",
			"0-1\n0-1x",
		])
			expect(parseThreadSiblings(g)).toBeNull();
	});

	test("a range of more than 256 is refused", () => {
		expect(parseThreadSiblings("0-1000")).toBeNull();
		expect(parseThreadSiblings("0-255")).toHaveLength(256);
	});
});

describe("parsePstateFacts", () => {
	test("status, governor, boost and energy preference of the mini PC", () => {
		expect(
			parsePstateFacts({
				status: fixture("sys/devices/system/cpu/amd_pstate/status"),
				governor: fixture(
					"sys/devices/system/cpu/cpu0/cpufreq/scaling_governor",
				),
				boost: fixture("sys/devices/system/cpu/cpufreq/boost"),
				energyPreference: fixture(
					"sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference",
				),
			}),
		).toEqual({
			pstateMode: "active",
			governor: "powersave",
			boost: "on",
			energyProfile: "performance",
		});
	});

	test("missing files give null; boost 0 is off", () => {
		expect(
			parsePstateFacts({
				status: null,
				governor: "",
				boost: "0",
				energyPreference: null,
			}),
		).toEqual({
			pstateMode: null,
			governor: null,
			boost: "off",
			energyProfile: null,
		});
	});

	test("hostile text is cleaned and cut", () => {
		const facts = parsePstateFacts({
			status: `a\n${"x".repeat(100)}`,
			governor: null,
			boost: null,
			energyPreference: null,
		});
		expect(facts.pstateMode?.length).toBeLessThanOrEqual(40);
		expect(facts.pstateMode).not.toMatch(/\n/);
	});
});

describe("parseCpuModel", () => {
	test("the first model name", () => {
		expect(parseCpuModel(fixture("proc/cpuinfo"))).toBe(
			"AMD Ryzen 5 5600U with Radeon Graphics",
		);
	});

	test("none gives null", () => {
		expect(parseCpuModel("processor : 0\n")).toBeNull();
		expect(parseCpuModel(null)).toBeNull();
	});
});

describe("seriesName", () => {
	test("lower-cases, replaces odd characters and bounds the length", () => {
		const taken = new Set<string>();
		expect(seriesName("Movies", taken)).toBe("movies");
		expect(seriesName("/mnt/neo/NAS share", new Set())).toBe(
			"mnt-neo-nas-share",
		);
		expect(seriesName("x".repeat(100), new Set())).toHaveLength(40);
		expect(seriesName("\n;'--", new Set())).toBe("x");
		expect(seriesName("nvme0n1", new Set())).toBe("nvme0n1");
	});

	test("never produces a character outside the series name rules", () => {
		for (const raw of [
			"a b",
			"é",
			"a/b",
			"A.B",
			"..",
			"a\u0000b",
			"'; drop table",
		])
			expect(seriesName(raw, new Set())).toMatch(/^[a-z0-9-]{1,40}$/);
	});

	test("a clash gets a number", () => {
		const taken = new Set<string>();
		expect([
			seriesName("a b", taken),
			seriesName("a-b", taken),
			seriesName("A_B", taken),
		]).toEqual(["a-b", "a-b-2", "a-b-3"]);
	});
});
