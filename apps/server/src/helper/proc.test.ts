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
import { HELPER_MAX_RESPONSE_BYTES, ProcTopResult } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LIMITS } from "./limits.js";
import {
	createProcModule,
	type ProcDeps,
	parsePasswd,
	parseStat,
	scopeOf,
} from "./proc.js";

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
}

const statLine = (f: Fake, ticks: number): string => {
	const fields = Array.from({ length: 52 }, () => "0");
	fields[0] = "S";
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
		limits: { ...LIMITS },
		...over,
	};
	const module = createProcModule(deps);
	return { top: module.ops["proc.top"], deps, module };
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

	test("a command line of 4 MiB is read to 4096 bytes only", async () => {
		const { top } = make([
			{ pid: 1, cmdline: Buffer.alloc(4 * 1024 * 1024, 0x41) },
		]);
		const out = await top({ sort: "cpu", limit: 1 });
		expect(out.processes[0]?.command.length).toBe(200);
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
		for (const allowed of ["stat", "cmdline", "cgroup", "meminfo", "smaps"])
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
