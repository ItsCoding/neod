import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	HELPER_MAX_RESPONSE_BYTES,
	HELPER_OPS,
	PROC_BRIEF_CHARS,
	PROC_DESCRIBE_MAX,
	PROC_SAMPLE_MAX,
	ProcSampleResult,
	ProcTopResult,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LIMITS } from "./limits.js";
import {
	createProcModule,
	listPids,
	type ProcDeps,
	parsePasswd,
	parseStat,
	scopeOf,
} from "./proc.js";
import { HOOK_ARGV0 } from "./proc-redact.js";

let root: string;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-proc-")));
	mkdirSync(join(root, "proc"));
	writeFileSync(
		join(root, "passwd"),
		"root:x:0:0:root:/root:/bin/bash\nneo:x:995:995::/var/lib/neo:/usr/sbin/nologin\n",
	);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface Fake {
	pid: number;
	comm?: string;
	/** utime + stime at the first read; `more` is added at the second. */
	ticks?: number;
	more?: number;
	start?: number;
	rssPages?: number;
	cmdline?: Buffer | string | null;
	cgroup?: string | null;
	uid?: number;
	/** Written verbatim instead of a generated stat line. */
	rawStat?: string;
	ppid?: number;
	flags?: number;
	minflt?: number;
	cminflt?: number;
	/** Written verbatim as `io`; null leaves the file out. */
	io?: string | null;
}

/** `/proc/<pid>/io` as the kernel prints it. */
const ioText = (read: number, write: number): string =>
	`rchar: 1\nwchar: 2\nsyscr: 3\nsyscw: 4\nread_bytes: ${read}\nwrite_bytes: ${write}\ncancelled_write_bytes: 4096\n`;

const statLine = (f: Fake, ticks: number): string => {
	const fields = Array.from({ length: 52 }, () => "0");
	fields[0] = "S";
	// field n of proc(5) is fields[n - 3]
	fields[1] = String(f.ppid ?? 1);
	fields[6] = String(f.flags ?? 0);
	fields[7] = String(f.minflt ?? 0);
	fields[8] = String(f.cminflt ?? 0);
	fields[11] = String(Math.floor(ticks / 2));
	fields[12] = String(ticks - Math.floor(ticks / 2));
	fields[19] = String(f.start ?? 1000);
	fields[21] = String(f.rssPages ?? 100);
	return `${f.pid} (${f.comm ?? "prog"}) ${fields.join(" ")}\n`;
};

const dirOf = (pid: number) => join(root, "proc", String(pid));

function plant(f: Fake): void {
	const dir = dirOf(f.pid);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "stat"), f.rawStat ?? statLine(f, f.ticks ?? 0));
	if (f.io !== null) writeFileSync(join(dir, "io"), f.io ?? ioText(0, 0));
	if (f.cmdline !== null)
		writeFileSync(
			join(dir, "cmdline"),
			f.cmdline ?? Buffer.from(`/usr/bin/${f.comm ?? "prog"}\0--flag\0`),
		);
	if (f.cgroup !== null)
		writeFileSync(
			join(dir, "cgroup"),
			f.cgroup ?? "0::/system.slice/prog.service\n",
		);
}

function make(
	fakes: Fake[],
	over: Partial<ProcDeps> = {},
	uids: Record<number, number> = {},
) {
	for (const f of fakes) plant(f);
	let clock = 10_000;
	const deps: ProcDeps = {
		procRoot: join(root, "proc"),
		passwdFile: join(root, "passwd"),
		now: () => 1_700_000_000_000,
		monotonic: () => clock,
		sleep: async (ms) => {
			clock += ms;
			// The processes used CPU while the helper waited.
			for (const f of fakes)
				if (f.more !== undefined && f.rawStat === undefined)
					writeFileSync(
						join(dirOf(f.pid), "stat"),
						statLine(f, (f.ticks ?? 0) + f.more),
					);
		},
		ownerOf: async (dir) => {
			const pid = Number(dir.slice(dir.lastIndexOf("/") + 1));
			const fake = fakes.find((f) => f.pid === pid);
			return fake ? (uids[pid] ?? fake.uid ?? 0) : null;
		},
		cpuCount: () => 4,
		listPids,
		limits: { ...LIMITS },
		...over,
	};
	const module = createProcModule(deps);
	return {
		top: module.ops["proc.top"],
		sample: module.ops["proc.sample"],
		/** Lets time pass on the helper's monotonic clock. */
		tick: (ms: number) => {
			clock += ms;
		},
		deps,
		module,
	};
}

describe("proc.top ranking", () => {
	const fakes: Fake[] = [
		{ pid: 10, comm: "idle", ticks: 5, more: 0, rssPages: 50 },
		{ pid: 20, comm: "busy", ticks: 100, more: 40, rssPages: 10 },
		{ pid: 30, comm: "fat", ticks: 7, more: 4, rssPages: 5000 },
		{ pid: 40, comm: "medium", ticks: 7, more: 20, rssPages: 700 },
	];

	test("by cpu: the share of a core over the window, largest first", async () => {
		const { top } = make(fakes);
		const out = await top({ sort: "cpu", limit: 10 });
		// 40 ticks in 0.4 s at 100 ticks per second is one whole core.
		expect(out.processes.map((p) => [p.pid, p.cpuPct])).toEqual([
			[20, 100],
			[40, 50],
			[30, 10],
			[10, 0],
		]);
		expect(out.windowMs).toBe(400);
		expect(out.sort).toBe("cpu");
	});

	test("by mem: resident bytes, largest first, with the page size of the host", async () => {
		const { top } = make(fakes);
		const out = await top({ sort: "mem", limit: 10 });
		expect(out.processes.map((p) => p.pid)).toEqual([30, 40, 10, 20]);
		expect(out.processes[0]?.rssBytes).toBe(5000 * 4096);
	});

	test("the page size comes from the kernel's own mapping when it says", async () => {
		mkdirSync(join(root, "proc", "self"));
		writeFileSync(
			join(root, "proc", "self", "smaps"),
			"00400000-00452000 r-xp 00000000 08:02 173521 /usr/bin/dbus\nSize: 328 kB\nKernelPageSize: 16 kB\nMMUPageSize: 16 kB\n",
		);
		const { top } = make([{ pid: 1, rssPages: 3 }]);
		expect((await top({ sort: "mem", limit: 1 })).processes[0]?.rssBytes).toBe(
			3 * 16 * 1024,
		);
	});

	test("limit cuts the list", async () => {
		const { top } = make(fakes);
		const out = await top({ sort: "cpu", limit: 2 });
		expect(out.processes.map((p) => p.pid)).toEqual([20, 40]);
		expect(out.totalProcesses).toBe(4);
	});

	test("a tie goes to the larger other measure, then to the lower number", async () => {
		const { top } = make([
			{ pid: 5, rssPages: 10 },
			{ pid: 3, rssPages: 10 },
			{ pid: 4, rssPages: 99 },
		]);
		expect(
			(await top({ sort: "cpu", limit: 10 })).processes.map((p) => p.pid),
		).toEqual([4, 3, 5]);
	});

	test("a process that began between the reads (another start time) shows no share", async () => {
		const { top, deps } = make([{ pid: 8, ticks: 10, more: 90, start: 1 }]);
		const sleep = deps.sleep;
		deps.sleep = async (ms) => {
			await sleep(ms);
			// a new process took the number: another start time, more ticks than the first
			writeFileSync(
				join(dirOf(8), "stat"),
				statLine({ pid: 8, start: 2 }, 500),
			);
		};
		expect((await top({ sort: "cpu", limit: 1 })).processes[0]?.cpuPct).toBe(0);
	});

	test("a process that ended between the reads is left out", async () => {
		const { top, deps } = make([
			{ pid: 1, ticks: 1 },
			{ pid: 2, ticks: 1 },
		]);
		const sleep = deps.sleep;
		deps.sleep = async (ms) => {
			await sleep(ms);
			rmSync(dirOf(2), { recursive: true });
		};
		const out = await top({ sort: "cpu", limit: 10 });
		expect(out.processes.map((p) => p.pid)).toEqual([1]);
	});

	test("a process that ended after the second read is skipped and the next one takes its place", async () => {
		const { top, deps } = make([
			{ pid: 1, ticks: 1, more: 50 },
			{ pid: 2, ticks: 1, more: 10 },
			{ pid: 3, ticks: 1, more: 5 },
		]);
		const owner = deps.ownerOf;
		deps.ownerOf = async (dir) => (dir.endsWith("/1") ? null : owner(dir));
		const out = await top({ sort: "cpu", limit: 2 });
		expect(out.processes.map((p) => p.pid)).toEqual([2, 3]);
	});

	test("with more processes than it examines it says so", async () => {
		const { top } = make(
			Array.from({ length: 6 }, (_, i) => ({ pid: i + 1 })),
			{ limits: { ...LIMITS, procMaxExamined: 4 } },
		);
		const out = await top({ sort: "cpu", limit: 100 });
		expect(out.truncated).toBe(true);
		expect(out.totalProcesses).toBe(4);
	});

	test("the answer parses with the schema and carries the machine's size", async () => {
		writeFileSync(
			join(root, "proc", "meminfo"),
			"MemTotal:       16384000 kB\nMemFree: 1 kB\n",
		);
		const { top } = make(fakes);
		const out = await top({ sort: "cpu", limit: 100 });
		expect(ProcTopResult.safeParse(out).success).toBe(true);
		expect(out.cpuCount).toBe(4);
		expect(out.memTotalBytes).toBe(16384000 * 1024);
		expect(out.sampledAt).toBe(1_700_000_000_000);
	});

	test("100 rows of the longest allowed text stay far below the answer limit", async () => {
		const many = Array.from({ length: 100 }, (_, i) => ({
			pid: i + 1,
			comm: "x".repeat(15),
			cmdline: Buffer.from(`${"y".repeat(4000)}\0`),
			cgroup: `0::/system.slice/${"z".repeat(300)}.service\n`,
		}));
		const { top } = make(many);
		const out = await top({ sort: "cpu", limit: 100 });
		expect(out.processes).toHaveLength(100);
		expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(
			HELPER_MAX_RESPONSE_BYTES / 20,
		);
	});
});

/** U+202E, a right-to-left override: the way a name makes `txt.exe` read as `exe.txt`. */
const bidi = String.fromCharCode(0x202e);

describe("proc.top rows", () => {
	test("users come from /etc/passwd, else the number", async () => {
		const { top } = make([
			{ pid: 1, uid: 0 },
			{ pid: 2, uid: 995 },
			{ pid: 3, uid: 4242 },
		]);
		const out = await top({ sort: "cpu", limit: 10 });
		expect(out.processes.map((p) => p.user)).toEqual(["root", "neo", "4242"]);
	});

	test("a missing /etc/passwd is not an error", async () => {
		const { top } = make([{ pid: 1, uid: 0 }], {
			passwdFile: join(root, "nope"),
		});
		expect((await top({ sort: "cpu", limit: 1 })).processes[0]?.user).toBe("0");
	});

	test("the command line is redacted and cut before it leaves", async () => {
		const { top } = make([
			{
				pid: 1,
				cmdline: Buffer.from(
					`/usr/bin/app\0--password=hunter2\0--token\0abc\0https://u:pw@h/x\0${"a".repeat(500)}\0`,
				),
			},
		]);
		const { command } =
			(await top({ sort: "cpu", limit: 1 })).processes[0] ?? {};
		expect(command).toContain("--password=[redacted]");
		expect(command).toContain("--token [redacted]");
		expect(command).toContain("https://[redacted]@h/x");
		expect(command).not.toMatch(/hunter2|abc |pw@/);
		expect(command?.length).toBe(200);
	});

	test("a process title padded with several NULs is one title and still redacted", async () => {
		const { top } = make([
			{ pid: 1, cmdline: Buffer.from("app --password hunter2 run\0\0\0\0") },
		]);
		const row = (await top({ sort: "cpu", limit: 1 })).processes[0];
		expect(row?.command).toBe("app --password [redacted] run");
	});

	test("an empty argument in the middle stays", async () => {
		const { top } = make([{ pid: 1, cmdline: Buffer.from("app\0\0x\0") }]);
		const row = (await top({ sort: "cpu", limit: 1 })).processes[0];
		expect(row?.command).toBe("app x");
	});

	test("an empty command line is a kernel thread, shown by its name in brackets", async () => {
		const { top } = make([{ pid: 2, comm: "kthreadd", cmdline: "" }]);
		const row = (await top({ sort: "cpu", limit: 1 })).processes[0];
		expect(row?.command).toBe("[kthreadd]");
	});

	test("an unreadable command line or cgroup gives an empty bracket name and the host scope", async () => {
		const { top } = make([
			{ pid: 2, comm: "gone", cmdline: null, cgroup: null },
		]);
		const row = (await top({ sort: "cpu", limit: 1 })).processes[0];
		expect(row?.command).toBe("[gone]");
		expect(row?.scope).toEqual({ kind: "host", name: "host" });
	});

	test("newlines, escapes and bidi marks in a command line never reach the row", async () => {
		const { top } = make([
			{
				pid: 1,
				comm: "ev\nil\u001b[2J",
				cmdline: Buffer.from(`a\nb\u001b[31m\0${bidi}exe.txt\0`),
			},
		]);
		const row = (await top({ sort: "cpu", limit: 1 })).processes[0];
		const text = `${row?.name}${row?.command}`;
		expect(text.includes(bidi)).toBe(false);
		expect(text).toContain("exe.txt");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
		expect(/[\u0000-\u001f\u007f]/.test(text)).toBe(false);
	});

	test("invalid UTF-8 in a command line is shown with question marks", async () => {
		const { top } = make([
			{ pid: 1, cmdline: Buffer.from([0x61, 0x00, 0xff, 0xfe, 0x62, 0x00]) },
		]);
		expect((await top({ sort: "cpu", limit: 1 })).processes[0]?.command).toBe(
			"a ??b",
		);
	});

	test("a command line of 4 MiB is read to 16 KiB only", async () => {
		expect(LIMITS.procCmdlineBytes).toBe(16 * 1024);
		const { top } = make([
			{ pid: 1, cmdline: Buffer.alloc(4 * 1024 * 1024, 0x41) },
		]);
		const out = await top({ sort: "cpu", limit: 1 });
		expect(out.processes[0]?.command.length).toBe(200);
	});

	test.each([
		// the most a hook may hold, in characters that take three bytes each
		["the longest deploy hook", 4000],
		["a script that is longer than what is read", 8000],
	])("%s is not shown", async (_name, chars) => {
		const script = `curl https://example.com/hook/abc123 ${"€".repeat(chars)}`;
		const { top, sample } = make([
			{
				pid: 1,
				cmdline: Buffer.from(`/bin/sh\0-e\0-c\0${script}\0${HOOK_ARGV0}\0`),
			},
		]);
		const row = (await top({ sort: "cpu", limit: 1 })).processes[0];
		expect(row?.command).toMatch(/^\/bin\/sh -e -c \[redacted\]/);
		expect(row?.command).not.toContain("abc123");
		const described = (await sample({ describe: [1] })).details[0];
		expect(described?.command).toBe(row?.command);
		expect(described?.brief).toBe("sh");
	});

	test("a name with parentheses and spaces cannot shift the fields", async () => {
		const { top } = make([
			{ pid: 1, comm: "a) S 1 2 3 (b", ticks: 0, more: 0, rssPages: 77 },
		]);
		const row = (await top({ sort: "cpu", limit: 1 })).processes[0];
		expect(row?.rssBytes).toBe(77 * 4096);
		expect(row?.name).toBe("a) S 1 2 3 (b");
	});
});

describe("what is listed and what is opened", () => {
	test("only plain numbers that are real directories count", async () => {
		const { top } = make([{ pid: 7 }]);
		mkdirSync(join(root, "proc", "self"));
		mkdirSync(join(root, "proc", "0"));
		mkdirSync(join(root, "proc", "007"));
		mkdirSync(join(root, "proc", "-1"));
		mkdirSync(join(root, "proc", "12abc"));
		writeFileSync(join(root, "proc", "99"), "a file called 99");
		mkdirSync(join(root, "elsewhere"));
		writeFileSync(join(root, "elsewhere", "stat"), "5 (x) S 0\n");
		symlinkSync(join(root, "elsewhere"), join(root, "proc", "55"));
		const out = await top({ sort: "cpu", limit: 100 });
		expect(out.processes.map((p) => p.pid)).toEqual([7]);
	});

	test("a stat file that is garbage drops the process, not the answer", async () => {
		const { top } = make([
			{ pid: 1, rawStat: "not a stat line at all" },
			{ pid: 2, rawStat: "2 (x) S 1" },
			{ pid: 3, rawStat: `4 (x) ${"0 ".repeat(50)}` },
			{ pid: 4, rawStat: `4 (x) S ${"x ".repeat(50)}` },
			{ pid: 5 },
		]);
		const out = await top({ sort: "cpu", limit: 100 });
		expect(out.processes.map((p) => p.pid)).toEqual([5]);
	});

	test("an empty /proc gives an empty list", async () => {
		const { top } = make([]);
		const out = await top({ sort: "mem", limit: 5 });
		expect(out.processes).toEqual([]);
		expect(out.totalProcesses).toBe(0);
	});

	test("a process's environment is never read", async () => {
		const { top } = make([{ pid: 1 }]);
		writeFileSync(join(dirOf(1), "environ"), "SECRET_VALUE=1");
		const out = await top({ sort: "cpu", limit: 1 });
		expect(JSON.stringify(out)).not.toContain("SECRET_VALUE");
	});

	test("the reader names only the files it may read (a change here is a change of the security surface)", () => {
		const source = readFileSync(
			fileURLToPath(new URL("./proc.ts", import.meta.url)),
			"utf8",
		)
			// comments name what is not read; only the code counts
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/^\s*\/\/.*$/gm, "");
		// the files it reads below /proc, by name
		for (const allowed of [
			"stat",
			"io",
			"cmdline",
			"cgroup",
			"meminfo",
			"smaps",
		])
			expect(source, allowed).toContain(`"${allowed}"`);
		for (const forbidden of [
			"environ",
			"/fd",
			'"maps"',
			'"root"',
			'"exe"',
			"kill",
			"spawn",
			"child_process",
			"execFile",
			"runChild",
		])
			expect(source, forbidden).not.toContain(forbidden);
	});
});

describe("the number of processors", () => {
	// Node's os.cpus() reads the frequency files of every processor under /sys on each call
	test("is read once when the helper starts, however often a look is taken", async () => {
		let reads = 0;
		const { sample, top, tick } = make([{ pid: 1, comm: "systemd" }], {
			cpuCount: () => {
				reads += 1;
				return 4;
			},
		});
		expect((await sample({ describe: [] })).cpuCount).toBe(4);
		tick(60_000);
		expect((await sample({ describe: [] })).cpuCount).toBe(4);
		expect((await top({ sort: "cpu", limit: 5 })).cpuCount).toBe(4);
		expect((await top({ sort: "cpu", limit: 5 })).cpuCount).toBe(4);
		expect(reads).toBe(1);
	});
});

describe("proc.sample counters", () => {
	test("every process with its parent, faults, CPU time, memory and the two byte counters", async () => {
		writeFileSync(join(root, "proc", "meminfo"), "MemTotal: 1000 kB\n");
		const { sample } = make([
			{ pid: 1, comm: "systemd", ppid: 0, start: 7 },
			{
				pid: 42,
				comm: "dd",
				ppid: 1,
				start: 900,
				ticks: 33,
				rssPages: 3,
				minflt: 120,
				cminflt: 30,
				io: ioText(33554432, 8192),
			},
		]);
		const out = await sample({ describe: [] });
		expect(ProcSampleResult.parse(out)).toEqual(out);
		expect(out.processes[1]).toEqual({
			pid: 42,
			startTime: 900,
			ppid: 1,
			name: "dd",
			ticks: 33,
			rssBytes: 3 * 4096,
			kernel: false,
			faults: 150,
			childFaults: 30,
			ended: false,
			// write_bytes, not the line that ends the same way: cancelled_write_bytes
			io: { readBytes: 33554432, writeBytes: 8192 },
		});
		expect(out.processes.map((p) => p.pid)).toEqual([1, 42]);
		expect(out).toMatchObject({
			sampledAt: 1_700_000_000_000,
			monotonicMs: 10_000,
			cpuCount: 4,
			memTotalBytes: 1000 * 1024,
			totalProcesses: 2,
			truncated: false,
			details: [],
		});
	});

	test.each([
		["missing", null],
		["empty", ""],
		["garbage", "not an io file"],
		["without write_bytes", "read_bytes: 5\n"],
		["a negative counter", "read_bytes: -5\nwrite_bytes: 1\n"],
		[
			"a counter past exact numbers",
			"read_bytes: 99999999999999999\nwrite_bytes: 1\n",
		],
	])(
		"an io file that is %s gives null, and the process stays",
		async (_n, io) => {
			const { sample } = make([{ pid: 5, io }]);
			const out = await sample({ describe: [] });
			expect(out.processes.map((p) => [p.pid, p.io])).toEqual([[5, null]]);
		},
	);

	test("an io file that cannot be read gives null", async () => {
		const { sample } = make([{ pid: 5, io: null }]);
		// reading a folder fails like a refused read does
		mkdirSync(join(dirOf(5), "io"));
		expect((await sample({ describe: [] })).processes[0]?.io).toBeNull();
	});

	test("a name with spaces and parentheses keeps the parent and the faults right", async () => {
		const { sample } = make([
			{
				pid: 1,
				comm: "a) S 1 2 3 (b",
				ppid: 77,
				minflt: 5,
				cminflt: 2,
			},
		]);
		expect((await sample({ describe: [] })).processes[0]).toMatchObject({
			name: "a) S 1 2 3 (b",
			ppid: 77,
			faults: 7,
			childFaults: 2,
		});
	});

	test("the kernel flag is PF_KTHREAD in field 9", async () => {
		const { sample } = make([
			{ pid: 2, comm: "kthreadd", flags: 0x00208040 },
			{ pid: 3, comm: "bash", flags: 0x00400000 },
		]);
		expect(
			(await sample({ describe: [] })).processes.map((p) => p.kernel),
		).toEqual([true, false]);
	});

	test("a process that is gone at the second listing is `ended`, one that only appears then is not listed", async () => {
		let listings = 0;
		const { sample } = make(
			[
				{ pid: 1, comm: "parent" },
				{ pid: 2, comm: "child", io: ioText(10, 20) },
			],
			{
				listPids: async (procRoot) => {
					listings += 1;
					if (listings === 2) {
						rmSync(dirOf(2), { recursive: true });
						plant({ pid: 3 });
					}
					return listPids(procRoot);
				},
			},
		);
		const out = await sample({ describe: [2] });
		expect(listings).toBe(2);
		expect(out.processes.map((p) => [p.pid, p.ended])).toEqual([
			[1, false],
			[2, true],
		]);
		// its counters are the last ones seen; it gets no details any more
		expect(out.processes[1]?.io).toEqual({ readBytes: 10, writeBytes: 20 });
		expect(out.details).toEqual([]);
	});

	test("a pid without a readable stat is skipped", async () => {
		const { sample } = make([{ pid: 1, rawStat: "garbage" }, { pid: 2 }]);
		const out = await sample({ describe: [1] });
		expect(out.processes.map((p) => p.pid)).toEqual([2]);
		expect(out.totalProcesses).toBe(1);
	});

	test("with more processes than it examines it says so", async () => {
		const { sample } = make(
			Array.from({ length: 6 }, (_, i) => ({ pid: i + 1 })),
			{ limits: { ...LIMITS, procMaxExamined: 4 } },
		);
		const out = await sample({ describe: [] });
		expect(out.truncated).toBe(true);
		expect(out.processes.map((p) => p.pid)).toEqual([1, 2, 3, 4]);
		// not ended: they are listed, only not examined
		expect(out.processes.every((p) => !p.ended)).toBe(true);
	});

	test("past the deadline it answers with what it has and says so", async () => {
		let at = 0;
		const { sample } = make(
			Array.from({ length: 6 }, (_, i) => ({ pid: i + 1 })),
			{
				// every look at the clock is 600 ms later than the one before
				monotonic: () => {
					at += 600;
					return at;
				},
				limits: { ...LIMITS, procConcurrency: 1 },
			},
		);
		const out = await sample({ describe: [] });
		expect(out.truncated).toBe(true);
		expect(out.processes.length).toBeGreaterThan(0);
		expect(out.processes.length).toBeLessThan(6);
		expect(out.processes.every((p) => !p.ended)).toBe(true);
	});

	test("a second call within a second is answered from the last look, a later one reads again", async () => {
		const { sample, tick } = make([{ pid: 1, io: ioText(1, 1) }]);
		const first = await sample({ describe: [] });
		writeFileSync(join(dirOf(1), "io"), ioText(2, 2));
		tick(999);
		const second = await sample({ describe: [] });
		expect(second.processes).toEqual(first.processes);
		expect(second.monotonicMs).toBe(first.monotonicMs);
		tick(1);
		const third = await sample({ describe: [] });
		expect(third.processes[0]?.io).toEqual({ readBytes: 2, writeBytes: 2 });
		expect(third.monotonicMs).toBe(first.monotonicMs + 1000);
	});

	test("two calls at the same time share one pass over /proc", async () => {
		let listings = 0;
		const { sample } = make([{ pid: 1 }], {
			listPids: (procRoot) => {
				listings += 1;
				return listPids(procRoot);
			},
		});
		await Promise.all([sample({ describe: [] }), sample({ describe: [] })]);
		expect(listings).toBe(2);
	});

	test("a failed look is not kept: the next call reads again", async () => {
		let broken = true;
		const { sample } = make([{ pid: 1 }], {
			listPids: (procRoot) => {
				if (broken) return Promise.reject(new Error("no /proc"));
				return listPids(procRoot);
			},
		});
		await expect(sample({ describe: [] })).rejects.toMatchObject({
			code: "INTERNAL",
		});
		broken = false;
		expect((await sample({ describe: [] })).processes).toHaveLength(1);
	});
});

describe("proc.sample details", () => {
	test("only for the described processes: user, redacted command line and scope", async () => {
		const { sample } = make([
			{ pid: 1 },
			{
				pid: 2,
				uid: 995,
				start: 55,
				cmdline: "app\0--password=hunter2\0",
				cgroup: "0::/system.slice/neo.service\n",
			},
			{ pid: 3, comm: "kworker/0:1", cmdline: "" },
		]);
		const out = await sample({ describe: [2, 3, 2, 4711] });
		expect(out.details).toEqual([
			{
				pid: 2,
				startTime: 55,
				user: "neo",
				command: "app --password=[redacted]",
				brief: "app",
				scope: { kind: "unit", name: "neo.service" },
			},
			expect.objectContaining({
				pid: 3,
				command: "[kworker/0:1]",
				brief: "[kworker/0:1]",
			}),
		]);
	});

	test("the details stop at the deadline of the call; the counters are whole and not marked truncated", async () => {
		const { sample, tick, deps } = make([{ pid: 1 }, { pid: 2 }, { pid: 3 }], {
			limits: { ...LIMITS, procConcurrency: 1 },
		});
		const owner = deps.ownerOf;
		// every process whose details are read takes 1.5 s
		deps.ownerOf = async (dir) => {
			tick(1500);
			return owner(dir);
		};
		const out = await sample({ describe: [1, 2, 3] });
		expect(out.details.map((d) => d.pid)).toEqual([1, 2]);
		expect(out.processes).toHaveLength(3);
		// a truncated look would read as "some processes were not examined"
		expect(out.truncated).toBe(false);
	});

	test("a call within a second still gets the details it asks for, from the same look", async () => {
		const { sample } = make([{ pid: 1 }, { pid: 2 }]);
		expect((await sample({ describe: [1] })).details).toMatchObject([
			{ pid: 1 },
		]);
		expect((await sample({ describe: [2] })).details).toMatchObject([
			{ pid: 2 },
		]);
	});

	test("a pid taken by another process between `stat` and the details gets none", async () => {
		const { sample, deps } = make([{ pid: 8, start: 1 }]);
		const owner = deps.ownerOf;
		deps.ownerOf = async (dir) => {
			writeFileSync(join(dirOf(8), "stat"), statLine({ pid: 8, start: 2 }, 0));
			return owner(dir);
		};
		const out = await sample({ describe: [8] });
		expect(out.processes[0]?.startTime).toBe(1);
		expect(out.details).toEqual([]);
	});

	test("the arguments: at most 256 pids, whole positive numbers, nothing else", () => {
		const args = HELPER_OPS["proc.sample"].args;
		const pids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
		expect(args.safeParse({ describe: [] }).success).toBe(true);
		expect(args.safeParse({ describe: pids(256) }).success).toBe(true);
		for (const bad of [
			{},
			{ describe: pids(257) },
			{ describe: [0] },
			{ describe: [1.5] },
			{ describe: ["1"] },
			{ describe: ["../1"] },
			{ describe: [], path: "/etc/shadow" },
		])
			expect(args.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
	});

	test("the largest answer the schema allows stays below the helper's answer limit", () => {
		// three bytes each in the answer: the worst a cleaned text can be
		const wide = (n: number) => "€".repeat(n);
		const big = Number.MAX_SAFE_INTEGER;
		const worst = {
			sampledAt: big,
			monotonicMs: big,
			cpuCount: 1024,
			memTotalBytes: big,
			totalProcesses: big,
			truncated: false,
			processes: Array.from({ length: PROC_SAMPLE_MAX }, () => ({
				pid: big,
				startTime: big,
				ppid: big,
				name: wide(64),
				ticks: big,
				rssBytes: big,
				kernel: false,
				faults: big,
				childFaults: big,
				ended: false,
				io: { readBytes: big, writeBytes: big },
			})),
			details: Array.from({ length: PROC_DESCRIBE_MAX }, () => ({
				pid: big,
				startTime: big,
				user: wide(32),
				command: wide(200),
				brief: wide(PROC_BRIEF_CHARS),
				scope: { kind: "container", name: wide(100) },
			})),
		};
		expect(ProcSampleResult.safeParse(worst).success).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(worst))).toBeLessThan(
			HELPER_MAX_RESPONSE_BYTES - 1024,
		);
		expect(
			ProcSampleResult.safeParse({
				...worst,
				processes: [...worst.processes, worst.processes[0]],
			}).success,
		).toBe(false);
	});
});

describe("scopeOf", () => {
	const hex = "0123456789abcdef".repeat(4);
	test.each([
		[
			`0::/system.slice/docker-${hex}.scope\n`,
			{ kind: "container", name: hex.slice(0, 12) },
		],
		[`0::/docker/${hex}\n`, { kind: "container", name: hex.slice(0, 12) }],
		[
			"0::/machine.slice/machine-qemu\\x2d3\\x2ddev\\x2ddebian\\x2d01.scope/libvirt/emulator\n",
			{ kind: "vm", name: "dev-debian-01" },
		],
		["0::/system.slice/neo.service\n", { kind: "unit", name: "neo.service" }],
		// found on the dev target: the whole host is inside an outer container
		[
			`0::/docker/${hex}/system.slice/neo.service\n`,
			{ kind: "unit", name: "neo.service" },
		],
		[
			`0::/docker/${hex}/system.slice/docker-${"ab".repeat(32)}.scope\n`,
			{ kind: "container", name: "abababababab" },
		],
		[
			"0::/system.slice/docker.service\n",
			{ kind: "unit", name: "docker.service" },
		],
		[
			"0::/user.slice/user-1000.slice/session-2.scope\n",
			{ kind: "user", name: "user-1000.slice" },
		],
		[
			"0::/user.slice/user-1000.slice/user@1000.service/app.slice/x.scope\n",
			{ kind: "user", name: "user-1000.slice" },
		],
		["0::/\n", { kind: "host", name: "host" }],
		["0::/init.scope\n", { kind: "unit", name: "init.scope" }],
		["", { kind: "host", name: "host" }],
		["garbage without colons", { kind: "host", name: "host" }],
		[
			"12:cpu:/\n1:name=systemd:/system.slice/cron.service\n",
			{ kind: "unit", name: "cron.service" },
		],
	])("%j", (text, expected) => {
		expect(scopeOf(text)).toEqual(expected);
	});

	test("an unreadable cgroup is the host", () => {
		expect(scopeOf(null)).toEqual({ kind: "host", name: "host" });
	});

	test("hostile names are cleaned and cut, and a fake container id is not one", () => {
		const out = scopeOf(`0::/system.slice/${"a\\x0ab".repeat(100)}.service\n`);
		expect(out.name.length).toBeLessThanOrEqual(100);
		expect(out.name).not.toContain("\n");
		expect(scopeOf("0::/system.slice/docker-xyz.scope\n").kind).toBe("unit");
	});
});

describe("parsing", () => {
	test("parseStat reads the fields by number from the last parenthesis", () => {
		const line = `42 (we ) ird) S ${Array.from({ length: 49 }, (_, i) => String(i + 4)).join(" ")}`;
		const fields = parseStat(line, 42);
		expect(fields?.comm).toBe("we ) ird");
		// field 14 and 15 are 14 and 15, field 22 is 22, field 24 is 24
		expect(fields?.ticks).toBe(14 + 15);
		expect(fields?.startTime).toBe(22);
		expect(fields?.rssPages).toBe(24);
	});

	test("a number that is not the directory's refuses the file", () => {
		expect(parseStat("41 (x) S 1", 42)).toBeNull();
	});

	test("parsePasswd keeps the first entry of a number and skips bad lines", () => {
		const names = parsePasswd("a:x:1:1\nb:x:1:1\n:x:2:2\nc:x:abc:3\nd\n");
		expect(names.get(1)).toBe("a");
		expect(names.size).toBe(1);
	});
});
