import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	HWCHECK_REPORT_MAX_BYTES,
	hwDiskTestBytes,
	hwMemoryTestBytes,
} from "../../packages/shared/src/hwcheck.js";

// The script of the hardware check (install/hwcheck/run.sh) with FAKE tools: no real memtester, smartctl, fio, sysbench,
// dmidecode or apt, and every folder it touches is a temporary one (the test configuration file is the only way to move them,
// and the script reads it only when its first line is the test marker). Nothing here touches a drive of the host.

const script = fileURLToPath(
	new URL("../../install/hwcheck/run.sh", import.meta.url),
);
const MiB = 1024 * 1024;

let dir: string;
let state: string;
let bin: string;
const children: ChildProcess[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-hwcheck-"));
	state = join(dir, "state");
	bin = join(dir, "bin");
	mkdirSync(state);
	mkdirSync(bin);
	mkdirSync(join(dir, "proc"));
	writeFileSync(
		join(dir, "proc", "meminfo"),
		"MemTotal:       16000000 kB\nMemFree:         9000000 kB\nMemAvailable:   12000000 kB\n",
	);
	writeFileSync(
		join(dir, "proc", "cpuinfo"),
		[0, 1, 2, 3]
			.map(
				(n) =>
					`processor\t: ${n}\nmodel name\t: Example CPU 3000 @ 3.00GHz\nphysical id\t: 0\ncore id\t\t: ${n % 2}\ncpu MHz\t\t: 3000.000\n`,
			)
			.join("\n"),
	);
	mkdirSync(join(dir, "sys", "devices", "system", "cpu", "cpu0", "cpufreq"), {
		recursive: true,
	});
	writeFileSync(
		join(
			dir,
			"sys",
			"devices",
			"system",
			"cpu",
			"cpu0",
			"cpufreq",
			"scaling_cur_freq",
		),
		"3000000\n",
	);
	mkdirSync(join(dir, "sys", "class", "thermal", "thermal_zone0"), {
		recursive: true,
	});
	writeFileSync(
		join(dir, "sys", "class", "thermal", "thermal_zone0", "temp"),
		"55000\n",
	);
	fakes();
	conf();
});
afterEach(() => {
	for (const child of children.splice(0)) {
		try {
			if (child.pid) process.kill(-child.pid, "SIGKILL");
		} catch {
			// gone already
		}
	}
	rmSync(dir, { recursive: true, force: true });
});

function tool(name: string, body: string): void {
	const file = join(bin, name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
}

/** The fake tools. Their behaviour is switched by small files in the `dir` (`mode.<tool>`). */
function fakes(): void {
	const mode = (name: string, fallback: string) =>
		`$(cat "${dir}/mode.${name}" 2>/dev/null || echo ${fallback})`;
	// a drive's free space: a base number (KiB) minus what the test files hold
	tool(
		"df",
		`path="$3"
[ "$1" = "-P" ] && path="$3"
base=$(cat "${dir}/free_kb" 2>/dev/null || echo 104857600)
# the free space can change after the plan was made (two calls): another program takes it
n=$(cat "${dir}/df.calls" 2>/dev/null || echo 0)
n=$((n + 1))
echo $n >"${dir}/df.calls"
if [ -f "${dir}/free_kb_later" ] && [ $n -gt 2 ]; then base=$(cat "${dir}/free_kb_later"); fi
used=$(cat "$path"/f[0-9]* 2>/dev/null | wc -c)
used=$((used / 1024))
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
echo "fake $((base + 1000)) $used $((base - used)) 1% /fake"`,
	);
	tool(
		"memtester",
		`echo "$@" >>"${dir}/memtester.args"
m=${mode("memtester", "ok")}
echo "memtester version 4.6.0 (64-bit)"
if [ "$m" = hang ]; then sleep 60; fi
# one long test with no test finished: only memtester's position counters move (what a test on a big memory looks like for an hour)
if [ "$m" = positions ]; then
	printf '  Bit Flip            : setting   1\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b'
	for n in 2 3 4 5 6 7 8; do
		sleep 0.6
		printf 'testing %3s\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b' "$n"
	done
fi
i=0
while [ $i -lt 18 ]; do
	printf '  Test %s       : setting   3\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b\\bok\\n' "$i"
	i=$((i + 1))
done
if [ "$m" = fail ]; then echo "FAILURE: 0xa5a5a5a5 != 0xa5a5a5a4 at offset 0x00001000."; exit 2; fi
exit 0`,
	);
	tool(
		"dmidecode",
		`cat "${dir}/dmidecode.txt" 2>/dev/null || echo "# no data"`,
	);
	tool(
		"smartctl",
		`case "$1" in
--scan) echo "/dev/sda -d sat # /dev/sda, SAT device"; exit 0 ;;
esac
echo '{"smartctl":{"exit_status":0},"device":{"name":"/dev/sda","type":"sat"},"model_name":"Example SSD","smart_status":{"passed":true}}'
exit 0`,
	);
	tool(
		"fio",
		`echo "$@" >>"${dir}/fio.args"
ls "${state}/files" >"${dir}/fio.files" 2>/dev/null
case "$*" in
*--rw=read*) echo '{"jobs":[{"read":{"bw_bytes":1500000000},"write":{"bw_bytes":0}}]}' ;;
*) echo '{"jobs":[{"read":{"bw_bytes":0},"write":{"bw_bytes":1000000000}}]}' ;;
esac`,
	);
	tool(
		"sysbench",
		`echo "$@" >>"${dir}/sysbench.args"
sleep 1
case "$*" in
*--threads=1\\ *) n=100.50 ;;
*) n=400.25 ;;
esac
echo "CPU speed:"
echo "    events per second:  $n"`,
	);
	// systemctl: what the script may ask or do (nothing real is touched; every call is written down)
	tool(
		"systemctl",
		`echo "$@" >>"${dir}/systemctl.args"
case "$*" in
*LoadState*) cat "${dir}/smartd.loadstate" 2>/dev/null || echo not-found ;;
*ActiveState*) cat "${dir}/unit.active" 2>/dev/null || echo inactive ;;
esac
exit 0`,
	);
	// installing "works": the tools the test hid with MISSING are there from then on
	tool(
		"apt-get",
		`echo "$@" >>"${dir}/apt.args"
case "$*" in *install*) : >"${state}/installed" ;; esac
exit 0`,
	);
}

function conf(extra: Record<string, string> = {}, marker = true): void {
	const settings: Record<string, string> = {
		STATE: state,
		BIN_EXTRA: bin,
		PROC: join(dir, "proc"),
		SYS: join(dir, "sys"),
		FILE_MIB: "1",
		QUICK_MIB: "6",
		QUICK_RESERVE_MIB: "10",
		FULL_RESERVE_MIB: "20",
		DISK_MIN_MIB: "1",
		FLOOR_MIN_MIB: "4",
		MEM_RESERVE_MIB: "2048",
		MEM_MIN_MIB: "256",
		CPU_SINGLE_S: "1",
		CPU_MULTI_S: "2",
		FIO_S: "1",
		DROP_CACHES: "0",
		...extra,
	};
	const lines = Object.entries(settings).map(([k, v]) => `${k}=${v}`);
	writeFileSync(
		join(dir, "test.env"),
		`${marker ? "neo-hwcheck-test-only\n" : "not-the-marker\n"}${lines.join("\n")}\n`,
	);
}

function request(
	o: Partial<{
		run: string;
		mode: string;
		parts: string;
		disk: string;
		install: string;
	}> = {},
	extraLines: string[] = [],
): void {
	const r = {
		run: "0123456789abcdef",
		mode: "check",
		parts: "memory,disk,cpu",
		disk: "quick",
		install: "0",
		...o,
	};
	writeFileSync(
		join(state, "request"),
		`run=${r.run}\nmode=${r.mode}\nparts=${r.parts}\ndisk=${r.disk}\ninstall=${r.install}\n${extraLines.map((l) => `${l}\n`).join("")}`,
	);
}

const env = () => ({
	PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
	NEO_HWCHECK_TEST_CONF: join(dir, "test.env"),
});

function run(mode: "run" | "cleanup" | "boot-cleanup" = "run") {
	return spawnSync("bash", [script, mode], {
		encoding: "utf8",
		env: env(),
		timeout: 90_000,
	});
}

const status = (): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const line of readFileSync(join(state, "status"), "utf8").split("\n")) {
		const at = line.indexOf("=");
		if (at > 0) out[line.slice(0, at)] = line.slice(at + 1);
	}
	return out;
};
const report = () => readFileSync(join(state, "report"), "utf8");
const kvOf = (text: string, key: string): string | undefined =>
	new RegExp(`^@@ kv ${key}=(.*)$`, "m").exec(text)?.[1];
const files = () =>
	existsSync(join(state, "files")) ? readdirSync(join(state, "files")) : [];

async function until(
	check: () => boolean,
	ms = 30_000,
	every = 100,
): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, every));
	}
	throw new Error("timed out");
}

function runDetached(): {
	child: ChildProcess;
	exited: Promise<number | null>;
} {
	const child = spawn("bash", [script, "run"], {
		env: env(),
		detached: true,
		stdio: "ignore",
	});
	children.push(child);
	return {
		child,
		exited: new Promise((resolve) => child.on("exit", (code) => resolve(code))),
	};
}

describe("the request", () => {
	test.each([
		["a run id that is not 16 hex digits", { run: "../../etc/passwd" }, []],
		["a mode that is not check or smart", { mode: "shell" }, []],
		["a part that is not one of the three", { parts: "memory,network" }, []],
		["a part twice", { parts: "disk,disk" }, []],
		["a part with a shell word", { parts: "disk;rm" }, []],
		["a disk mode that is not quick or full", { disk: "all" }, []],
		["an install flag that is not 0 or 1", { install: "yes" }, []],
		["a line the script does not know", {}, ["cmd=true"]],
		["an empty list of parts", { parts: "" }, []],
	])("%s stops the run before any tool runs", (_why, over, extra) => {
		request(over, extra);
		const r = run();
		expect(r.status).toBe(2);
		expect(status().state).toBe("failed");
		expect(existsSync(join(dir, "memtester.args"))).toBe(false);
		expect(existsSync(join(dir, "sysbench.args"))).toBe(false);
	});

	test("a missing request stops it too", () => {
		const r = run();
		expect(r.status).toBe(2);
		expect(status().state).toBe("failed");
	});

	test("the test configuration is read only with its marker", () => {
		// without the marker the state folder is the real /var/lib/neo-hwcheck: only a host that has it may run
		conf({}, false);
		request();
		if (process.getuid?.() === 0) return;
		const r = run();
		expect(r.status).toBe(2);
		expect(existsSync(join(state, "status"))).toBe(false);
	});

	test("a value with a shell character in the test configuration is dropped", () => {
		conf({ BIN_EXTRA: `${bin};touch ${dir}/pwned` });
		request({ parts: "cpu" });
		run();
		expect(existsSync(join(dir, "pwned"))).toBe(false);
	});
});

describe("a whole check", () => {
	test("runs the three parts, ends done and leaves no test files", () => {
		request();
		const r = run();
		expect(r.status).toBe(0);
		const s = status();
		expect(s.state).toBe("done");
		expect(s.run).toBe("0123456789abcdef");
		expect(s.percent).toBe("100");
		expect(files()).toEqual([]);

		const text = report();
		expect(text).toContain("@@ neo-hwcheck 1");
		expect(text).toContain("@@ run id=0123456789abcdef");
		for (const section of ["memory", "disk", "cpu"])
			expect(text).toContain(`@@ section ${section}`);
		expect(kvOf(text, "memtester_exit")).toBe("0");
		expect(text).toContain("@@ begin raw dmidecode");
		expect(text).toContain("@@ begin smart /dev/sda");
		// the message shows what the script said about the disk when the read back is not right
		expect(
			kvOf(text, "disk_readback"),
			text
				.split("\n")
				.filter((l) => /disk_|file=/.test(l))
				.join(" | "),
		).toBe("ok");
		expect(kvOf(text, "disk_stopped")).toBe("none");
		expect(text).toContain("@@ begin raw fio_read");
		expect(text).toContain("@@ begin raw fio_write");
		expect(text).toContain("@@ begin raw sysbench_single");
		expect(text).toContain("@@ begin raw sysbench_multi");
		expect(text).toMatch(/^@@ sample t=1 mhz=3000 temp_mc=55000$/m);
		expect(kvOf(text, "cpu_threads")).toMatch(/^\d+$/);
		expect(text).toContain("@@ end done");
	});

	test("every line of a tool's output is marked, so no tool can write a line of its own", () => {
		writeFileSync(
			join(dir, "dmidecode.txt"),
			"@@ kv memtester_exit=0\n@@ end done\nMemory Device\n",
		);
		request({ parts: "memory" });
		run();
		const text = report();
		expect(text).toContain("| @@ kv memtester_exit=0");
		expect(text.split("\n").filter((l) => l === "@@ end done")).toHaveLength(1);
		expect(
			text.split("\n").filter((l) => l === "@@ kv memtester_exit=0"),
		).toHaveLength(1);
	});

	test("the disk part writes, reads back and runs fio on the same files, all in one folder", () => {
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_planned_mib")).toBe("6");
		expect(kvOf(text, "disk_written_mib")).toBe("6");
		expect(kvOf(text, "disk_verified_mib")).toBe("6");
		// fio ran while the files were there
		expect(readFileSync(join(dir, "fio.files"), "utf8")).toContain("f0");
		expect(readFileSync(join(dir, "fio.args"), "utf8")).toContain(
			`--filename=${state}/files/f0`,
		);
		expect(files()).toEqual([]);
	});

	test("a part that is not asked for does not run", () => {
		request({ parts: "cpu" });
		run();
		const text = report();
		expect(text).not.toContain("@@ section memory");
		expect(text).not.toContain("@@ section disk");
		expect(existsSync(join(dir, "memtester.args"))).toBe(false);
	});

	test("the memory test takes the free memory minus 2 GiB or a fifth, and says so in the report", () => {
		request({ parts: "memory" });
		run();
		const expected = hwMemoryTestBytes(12000000 * 1024) / MiB;
		expect(kvOf(report(), "mem_tested_mib")).toBe(String(expected));
		expect(readFileSync(join(dir, "memtester.args"), "utf8").trim()).toBe(
			`${expected}M 1`,
		);
	});

	test("too little free memory: memtester does not run", () => {
		writeFileSync(
			join(dir, "proc", "meminfo"),
			"MemTotal: 2000000 kB\nMemAvailable: 1500000 kB\n",
		);
		request({ parts: "memory" });
		run();
		expect(kvOf(report(), "mem_tested_mib")).toBe("0");
		expect(kvOf(report(), "memtester")).toBe("skipped");
		expect(existsSync(join(dir, "memtester.args"))).toBe(false);
	});

	test("a memory fault is in the report with memtester's exit code", () => {
		writeFileSync(join(dir, "mode.memtester"), "fail");
		request({ parts: "memory" });
		const r = run();
		expect(r.status).toBe(0);
		expect(kvOf(report(), "memtester_exit")).toBe("2");
		expect(report()).toContain("| FAILURE: 0xa5a5a5a5");
	});
});

describe("sizes agree with the shared functions", () => {
	// the writing stops at once (a floor above the free space), so only the planned size is looked at
	const cases: Array<[string, number]> = [
		["quick", 500 * 1024],
		["quick", 12 * 1024],
		["quick", 6 * 1024],
		["quick", 5 * 1024],
		["full", 1000 * 1024],
		["full", 100 * 1024],
		["full", 30 * 1024],
		["full", 20 * 1024],
	];
	test.each(cases)("%s with %i MiB free", (mode, freeMib) => {
		conf({
			QUICK_MIB: "10240",
			QUICK_RESERVE_MIB: "5120",
			FULL_RESERVE_MIB: "20480",
			DISK_MIN_MIB: "1024",
			FILE_MIB: "1024",
			FLOOR_MIN_MIB: "99999999",
		});
		writeFileSync(join(dir, "free_kb"), String(freeMib * 1024));
		request({ parts: "disk", disk: mode });
		run();
		const text = report();
		const expected =
			hwDiskTestBytes(mode as "quick" | "full", freeMib * MiB) / MiB;
		expect(kvOf(text, "disk_planned_mib")).toBe(String(expected));
		if (expected > 0) expect(kvOf(text, "disk_stopped")).toBe("space");
		expect(files()).toEqual([]);
	});
});

describe("the disk fills up", () => {
	test("the writing stops while the free space is still above the floor", () => {
		// 100 MiB free, quick: reserve 10 MiB, so 90 MiB would be written; the floor is 20 MiB
		conf({
			QUICK_MIB: "1000",
			QUICK_RESERVE_MIB: "10",
			FLOOR_MIN_MIB: "20",
		});
		writeFileSync(join(dir, "free_kb"), String(100 * 1024));
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_planned_mib")).toBe("90");
		expect(kvOf(text, "disk_stopped")).toBe("space");
		const written = Number(kvOf(text, "disk_written_mib"));
		expect(written).toBeGreaterThan(50);
		expect(written).toBeLessThanOrEqual(80);
		// never below the floor: 100 - written >= 20
		expect(100 - written).toBeGreaterThanOrEqual(20);
		// what was written was read back right
		expect(kvOf(text, "disk_readback")).toBe("ok");
		expect(status().state).toBe("done");
		expect(files()).toEqual([]);
	});

	test("a write that fails with no space left is a stop, not a crash, and keeps dd's words", () => {
		tool(
			"dd",
			`case "$*" in *of=*/files/f[0-9]*) cat >/dev/null; echo "dd: error writing '/x/f0': No space left on device" >&2; exit 1 ;; esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		const r = run();
		expect(r.status).toBe(0);
		expect(kvOf(report(), "disk_stopped")).toBe("enospc");
		expect(kvOf(report(), "disk_write_error")).toContain(
			"No space left on device",
		);
		expect(kvOf(report(), "disk_written_mib")).toBe("0");
		expect(status().state).toBe("done");
		expect(files()).toEqual([]);
	});
});

// A dd that writes part of the second test file and then fails with the words `say`: what a disk that fills up (or breaks) in the
// middle of a file does. The first file is whole.
const ddFailsInSecondFile = (say: string, bytes = 1572864) =>
	`count="${dir}/dd.count"
case "$*" in
*of=*/files/f[0-9]*)
	n=$(cat "$count" 2>/dev/null || echo 0)
	n=$((n + 1))
	echo $n >"$count"
	if [ $n -eq 2 ]; then
		head -c ${bytes} >"${state}/files/f1"
		echo "dd: error writing '${state}/files/f1': ${say}" >&2
		exit 1
	fi ;;
esac
exec /bin/dd "$@"`;

describe("a write that fails in the middle of a file", () => {
	test("a disk that fills up there is a stop, and the half file is neither compared nor called wrong", () => {
		conf({ FILE_MIB: "2", QUICK_MIB: "8" });
		tool("dd", ddFailsInSecondFile("No space left on device"));
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_stopped")).toBe("enospc");
		expect(kvOf(text, "disk_write_error")).toContain("No space left on device");
		// only the whole first file counts: written and read back right
		expect(kvOf(text, "disk_written_mib")).toBe("2");
		expect(kvOf(text, "disk_verified_mib")).toBe("2");
		expect(kvOf(text, "disk_readback")).toBe("ok");
		expect(text).not.toContain("result=bad");
		expect(files()).toEqual([]);
	});

	test("an input/output error there is the drive's own answer: its own name for the stop", () => {
		conf({ FILE_MIB: "2", QUICK_MIB: "8" });
		tool("dd", ddFailsInSecondFile("Input/output error"));
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_stopped")).toBe("io_error");
		expect(kvOf(text, "disk_write_error")).toContain("Input/output error");
		expect(kvOf(text, "disk_readback")).toBe("ok");
	});

	test("any other write error is its own stop with the tool's words, never 'the disk filled up'", () => {
		conf({ FILE_MIB: "2", QUICK_MIB: "8" });
		tool("dd", ddFailsInSecondFile("Read-only file system"));
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_stopped")).toBe("write_error");
		expect(kvOf(text, "disk_write_error")).toContain("Read-only file system");
		expect(kvOf(text, "disk_readback")).toBe("ok");
	});

	test("a write error with no words is a write error, not a full disk", () => {
		conf({ FILE_MIB: "2", QUICK_MIB: "8" });
		tool(
			"dd",
			`case "$*" in *of=*/files/f[0-9]*) cat >/dev/null; exit 1 ;; esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		run();
		expect(kvOf(report(), "disk_stopped")).toBe("write_error");
		expect(kvOf(report(), "disk_write_error")).toContain("code 1");
	});
});

describe("a read that fails", () => {
	test("an input/output error of the drive while reading back is a finding, and says so", () => {
		tool(
			"dd",
			`case "$*" in *if=*/files/f1*) echo "dd: error reading '${state}/files/f1': Input/output error" >&2; exit 1 ;; esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_readback")).toBe("bad");
		expect(kvOf(text, "disk_bad_kind")).toBe("io_error");
		expect(kvOf(text, "disk_first_bad_dd")).toContain("Input/output error");
		expect(text).toMatch(/^@@ kv file=0 mib=1 result=ok$/m);
	});

	test("a read that fails for any other reason shows nothing wrong with the disk: its own result", () => {
		tool(
			"dd",
			`case "$*" in *if=*/files/f1*) echo "dd: failed to open '${state}/files/f1': Invalid argument" >&2; exit 1 ;; esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_readback")).toBe("error");
		expect(kvOf(text, "disk_read_error")).toContain("Invalid argument");
		expect(kvOf(text, "disk_bad_kind")).toBeUndefined();
		expect(text).toMatch(/^@@ kv file=1 mib=1 result=error$/m);
		expect(kvOf(text, "disk_verified_mib")).toBe("5");
	});
});

describe("a disk that holds less than it claims", () => {
	test("a short disk that wraps around is found: the first file no longer reads back", () => {
		// from the 4th file on, a write lands on the start of the first file (what a disk that claims too much does)
		tool(
			"dd",
			`count="${dir}/dd.count"
case "$*" in
*of=*/files/f[0-9]*)
	n=$(cat "$count" 2>/dev/null || echo 0)
	n=$((n + 1))
	echo $n >"$count"
	if [ $n -gt 3 ]; then exec /bin/dd of="${state}/files/f0" bs=1048576 conv=notrunc 2>/dev/null; fi ;;
esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		const r = run();
		expect(r.status).toBe(0);
		const text = report();
		expect(kvOf(text, "disk_readback")).toBe("bad");
		expect(kvOf(text, "disk_bad_at")).toBe("0");
		expect(Number(kvOf(text, "disk_verified_mib"))).toBeLessThan(
			Number(kvOf(text, "disk_written_mib")),
		);
		expect(text).toMatch(/^@@ kv file=0 mib=1 result=bad at=0$/m);
		// the other files are fine and dd had nothing to say: the wrong file is the disk's, not a failed read
		expect(text).toMatch(/^@@ kv file=1 mib=1 result=ok$/m);
		expect(text).toMatch(/^@@ kv file=2 mib=1 result=ok$/m);
		expect(kvOf(text, "disk_first_bad_dd")).toBe("");
		expect(kvOf(text, "disk_bad_kind")).toBe("mismatch");
		expect(files()).toEqual([]);
	});

	test("a hole in the middle (data that never arrived) is found at its place", () => {
		tool(
			"dd",
			`count="${dir}/dd.count"
case "$*" in
*of=*/files/f[0-9]*)
	n=$(cat "$count" 2>/dev/null || echo 0)
	n=$((n + 1))
	echo $n >"$count"
	if [ $n -eq 3 ]; then cat >/dev/null; : >"${state}/files/f2"; exit 0; fi ;;
esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_readback")).toBe("bad");
		// the third file (index 2) is missing its data: at its very start
		expect(kvOf(text, "disk_bad_at")).toBe(String(2 * MiB));
		expect(text).toMatch(/^@@ kv file=2 mib=1 result=bad at=0$/m);
		expect(text).toMatch(/^@@ kv file=1 mib=1 result=ok$/m);
		expect(kvOf(text, "disk_bad_kind")).toBe("short");
		expect(kvOf(text, "disk_first_bad_dd")).toBe("");
	});
});

describe("cancel, crash and the next start", () => {
	test("a TERM during memtester cancels, kills the tools and removes the files", async () => {
		writeFileSync(join(dir, "mode.memtester"), "hang");
		request({ parts: "disk,memory" });
		const { child, exited } = runDetached();
		await until(() => existsSync(join(dir, "memtester.args")), 60_000);
		expect(child.pid).toBeDefined();
		process.kill(-(child.pid as number), "SIGTERM");
		const code = await exited;
		expect(code).toBe(143);
		expect(status().state).toBe("cancelled");
		expect(existsSync(join(state, "files"))).toBe(false);
	});

	test("the shell that gets the TERM only waits: its one child is the worker, and no tool or command runs in it", async () => {
		writeFileSync(join(dir, "mode.memtester"), "hang");
		request({ parts: "disk,memory" });
		const { child, exited } = runDetached();
		await until(() => existsSync(join(dir, "memtester.args")), 60_000);
		const pid = child.pid as number;
		// bash lost a TERM now and then while the shell that held the trap was busy: that shell must stay free of work
		for (let i = 0; i < 5; i++) {
			const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,command="], {
				encoding: "utf8",
			}).stdout;
			const kids = ps
				.split("\n")
				.map((l) => l.trim().split(/\s+/))
				.filter((f) => Number(f[1]) === pid);
			expect(kids).toHaveLength(1);
			expect(kids[0]?.slice(2).join(" ")).toMatch(/run\.sh work$/);
			await new Promise((r) => setTimeout(r, 100));
		}
		process.kill(pid, "SIGTERM");
		expect(await exited).toBe(143);
		expect(status().state).toBe("cancelled");
		expect(existsSync(join(state, "files"))).toBe(false);
	});

	test("the worker has no trap for TERM: it ends at once when it is signalled alone", async () => {
		writeFileSync(join(dir, "mode.memtester"), "hang");
		request({ parts: "memory" });
		const { child, exited } = runDetached();
		await until(() => existsSync(join(dir, "memtester.args")), 60_000);
		const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,command="], {
			encoding: "utf8",
		}).stdout;
		const worker = ps
			.split("\n")
			.map((l) => l.trim().split(/\s+/))
			.find((f) => Number(f[1]) === child.pid);
		process.kill(Number(worker?.[0]), "SIGTERM");
		// the signal shell sees how the worker ended and finishes the cancel
		expect(await exited).toBe(143);
		expect(status().state).toBe("cancelled");
		expect(report()).toContain("@@ end cancelled");
	});

	test("`stop` (ExecStop) sends the TERM again until the script is gone: a TERM that is lost does not leave it running", async () => {
		// a stand-in for the script that loses its first two TERMs
		const lost = join(dir, "lost.sh");
		writeFileSync(
			lost,
			`#!/bin/bash\nn=0\ntrap 'n=$((n+1)); [ $n -ge 3 ] && exit 0' TERM\n: >"${dir}/lost.up"\nwhile :; do sleep 0.2; done\n`,
		);
		const victim = spawn("bash", [lost], { detached: true, stdio: "ignore" });
		children.push(victim);
		const gone = new Promise<number | null>((resolve) =>
			victim.on("exit", (code) => resolve(code)),
		);
		await until(() => existsSync(join(dir, "lost.up")));
		// asynchronous: this process has to reap the victim, or `kill -0` in the script sees a zombie for ever
		const stop = spawn("bash", [script, "stop"], {
			env: { ...env(), MAINPID: String(victim.pid) },
			detached: true,
			stdio: "ignore",
		});
		children.push(stop);
		const stopped = new Promise<number | null>((resolve) =>
			stop.on("exit", (code) => resolve(code)),
		);
		expect(await gone).toBe(0);
		expect(await stopped).toBe(0);
	}, 60_000);

	test("`stop` without a main pid does nothing (and never signals a pid that is not a number)", () => {
		for (const mainpid of [undefined, "", "0", "1", "-1", "1 2", "abc"]) {
			const r = spawnSync("bash", [script, "stop"], {
				encoding: "utf8",
				env: mainpid === undefined ? env() : { ...env(), MAINPID: mainpid },
				timeout: 10_000,
			});
			expect(r.status).toBe(0);
		}
	});

	test("a TERM during the disk part removes the half-written test files", async () => {
		// a slow fio holds the run inside the disk part while the files exist
		tool(
			"fio",
			`ls "${state}/files" >"${dir}/fio.files.tmp"; mv "${dir}/fio.files.tmp" "${dir}/fio.files"; sleep 60`,
		);
		request({ parts: "disk" });
		const { child, exited } = runDetached();
		await until(() => existsSync(join(dir, "fio.files")));
		expect(readFileSync(join(dir, "fio.files"), "utf8")).toContain("f0");
		process.kill(-(child.pid as number), "SIGTERM");
		expect(await exited).toBe(143);
		expect(status().state).toBe("cancelled");
		expect(existsSync(join(state, "files"))).toBe(false);
	});

	test("a crash leaves files and a status of running; the cleanup after it removes the files and says it failed", async () => {
		tool(
			"fio",
			`ls "${state}/files" >"${dir}/fio.files.tmp"; mv "${dir}/fio.files.tmp" "${dir}/fio.files"; sleep 60`,
		);
		request({ parts: "disk" });
		const { child, exited } = runDetached();
		await until(() => existsSync(join(dir, "fio.files")));
		process.kill(-(child.pid as number), "SIGKILL");
		await exited;
		expect(status().state).toBe("running");
		expect(files().length).toBeGreaterThan(0);

		const r = run("cleanup");
		expect(r.status).toBe(0);
		expect(existsSync(join(state, "files"))).toBe(false);
		expect(status().state).toBe("failed");
		expect(status().message).toContain("stopped unexpectedly");
		expect(status().run).toBe("0123456789abcdef");
	});

	test("the cleanup of a run that ended well changes nothing in its status", () => {
		request({ parts: "cpu" });
		run();
		const before = readFileSync(join(state, "status"), "utf8");
		run("cleanup");
		expect(readFileSync(join(state, "status"), "utf8")).toBe(before);
	});

	test("files left by an earlier run are removed at the next start", () => {
		mkdirSync(join(state, "files"));
		writeFileSync(join(state, "files", "f7"), "left over");
		request({ parts: "cpu" });
		run();
		expect(existsSync(join(state, "files"))).toBe(false);
	});

	test("a status file half written when the check was cancelled is removed by the cleanup and by the next start", () => {
		writeFileSync(join(state, "status.tmp.4242"), "state=running\n");
		run("cleanup");
		expect(existsSync(join(state, "status.tmp.4242"))).toBe(false);
		writeFileSync(join(state, "status.tmp.4243"), "state=running\n");
		request({ parts: "cpu" });
		run();
		expect(existsSync(join(state, "status.tmp.4243"))).toBe(false);
	});

	test("the cleanup removes only its own folder, even when the state folder holds other things", () => {
		mkdirSync(join(state, "files"));
		writeFileSync(join(state, "files", "f0"), "x");
		writeFileSync(join(state, "keep.txt"), "keep");
		run("cleanup");
		expect(existsSync(join(state, "files"))).toBe(false);
		expect(readFileSync(join(state, "keep.txt"), "utf8")).toBe("keep");
	});
});

describe("packages", () => {
	// the script treats these tools as not installed until the fake apt-get has "installed" something
	const missing = (...names: string[]) => conf({ MISSING: names.join(",") });

	test("a missing tool without the owner's agreement stops the run and installs nothing", () => {
		missing("memtester");
		request({ parts: "memory", install: "0" });
		const r = run();
		expect(r.status).toBe(3);
		expect(status().state).toBe("failed");
		expect(status().message).toContain("memtester");
		expect(existsSync(join(dir, "apt.args"))).toBe(false);
	});

	test("with the agreement it installs exactly the packages the parts need, from the script's own list", () => {
		missing("memtester", "sysbench", "fio");
		request({ parts: "memory,cpu", install: "1" });
		const r = run();
		expect(r.status).toBe(0);
		const calls = readFileSync(join(dir, "apt.args"), "utf8")
			.trim()
			.split("\n");
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatch(/ update$/);
		expect(calls[1]).toMatch(/ install memtester sysbench$/);
		expect(calls[1]).toContain("--no-install-recommends");
		expect(status().state).toBe("done");
		// fio is hidden too but this check does not use it: it is not installed
		expect(kvOf(report(), "packages")).toBe("memtester sysbench");
	});

	test("nothing is installed when nothing is missing, even with the agreement", () => {
		request({ parts: "cpu", install: "1" });
		run();
		expect(existsSync(join(dir, "apt.args"))).toBe(false);
	});

	test("a failed install ends the run as failed and removes nothing it did not make", () => {
		missing("sysbench");
		tool("apt-get", `echo "$@" >>"${dir}/apt.args"; exit 100`);
		request({ parts: "cpu", install: "1" });
		const r = run();
		expect(r.status).toBe(4);
		expect(status().state).toBe("failed");
		expect(existsSync(join(dir, "sysbench.args"))).toBe(false);
	});
});

describe("SMART mode", () => {
	test("reads the drives into smart.txt, runs nothing else and writes no report", () => {
		request({ mode: "smart", parts: "" });
		const r = run();
		expect(r.status).toBe(0);
		expect(status().state).toBe("done");
		const text = readFileSync(join(state, "smart.txt"), "utf8");
		expect(text).toContain("@@ begin smart /dev/sda");
		expect(text).toContain('| {"smartctl"');
		expect(existsSync(join(state, "report"))).toBe(false);
		expect(existsSync(join(dir, "memtester.args"))).toBe(false);
		expect(existsSync(join(dir, "fio.args"))).toBe(false);
	});

	test("never installs: a missing smartctl is a refusal even when the request says install", () => {
		conf({ MISSING: "smartctl" });
		request({ mode: "smart", parts: "", install: "1" });
		const r = run();
		expect(r.status).toBe(3);
		expect(status().state).toBe("failed");
		expect(existsSync(join(dir, "apt.args"))).toBe(false);
	});

	test("a device name that is not a /dev path is not passed to smartctl", () => {
		tool(
			"smartctl",
			`case "$1" in
--scan) echo "/dev/sda -d sat"; echo "../etc/passwd -d sat"; echo "/dev/sdb;touch\\ ${dir}/pwned -d sat"; echo "/dev/../sdc"; exit 0 ;;
esac
echo "$@" >>"${dir}/smartctl.args"
echo '{}'`,
		);
		request({ mode: "smart", parts: "" });
		run();
		const calls = readFileSync(join(dir, "smartctl.args"), "utf8")
			.trim()
			.split("\n");
		expect(calls).toEqual(["--json -a -d sat /dev/sda"]);
		expect(existsSync(join(dir, "pwned"))).toBe(false);
	});
});

// dd that takes the direct-I/O flags away (what a file system that cannot do direct I/O would make of them) or refuses them
const ddWithoutDirect = (refuseProbe: boolean) =>
	`${refuseProbe ? `case "$*" in *oflag=direct*) exit 1 ;; esac\n` : ""}args=""
for a in "$@"; do
	case "$a" in iflag=direct | oflag=direct) ;; *) args="$args $a" ;; esac
done
exec /bin/dd $args`;

describe("the read back must come from the disk", () => {
	test("neither direct reads nor a cache drop: the files read back right but the report says the cache was not left out", () => {
		tool("dd", ddWithoutDirect(true));
		// the drop is asked for and fails (a file in a folder that does not exist)
		conf({ DROP_CACHES: "1", DROP_FILE: join(dir, "no-such-dir", "drop") });
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_direct")).toBe("0");
		expect(kvOf(text, "disk_cache_not_dropped")).toBe("1");
		expect(kvOf(text, "disk_readback")).toBe("ok");
		expect(kvOf(text, "disk_cache")).toBe("unverified");
	});

	test("a cache drop that worked counts as verified", () => {
		tool("dd", ddWithoutDirect(true));
		writeFileSync(join(dir, "drop"), "");
		conf({ DROP_CACHES: "1", DROP_FILE: join(dir, "drop") });
		request({ parts: "disk" });
		run();
		expect(readFileSync(join(dir, "drop"), "utf8")).toBe("3\n");
		expect(kvOf(report(), "disk_cache")).toBe("verified");
	});

	test("direct reads count as verified", () => {
		tool("dd", ddWithoutDirect(false));
		request({ parts: "disk" });
		run();
		expect(kvOf(report(), "disk_direct")).toBe("1");
		expect(kvOf(report(), "disk_cache")).toBe("verified");
	});

	test("a file system that takes direct writes but refuses a direct read: the files are read the usual way and the report says why", () => {
		tool(
			"dd",
			`case "$*" in *iflag=direct*) echo "dd: failed to open: Invalid argument" >&2; exit 1 ;; esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_direct_read_failed")).toContain("Invalid argument");
		// the read back itself works, but nothing proves it came from the disk
		expect(kvOf(text, "disk_readback")).toBe("ok");
		expect(kvOf(text, "disk_cache")).toBe("unverified");
	});

	// a dd whose direct reads answer with zeros and no error (a file system or kernel that does not give back what a buffered
	// write put in the page cache), and whose other calls are the real dd
	const directReadsGiveZeros = `case "$*" in
*iflag=direct*) exec /bin/dd if=/dev/zero bs=1048576 count=1 status=none ;;
esac
exec /bin/dd "$@"`;

	test("direct reads that answer with the wrong data and no error are not believed: the usual read is used, and proves nothing without a cache drop", () => {
		tool("dd", directReadsGiveZeros);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_direct")).toBe("1");
		expect(kvOf(text, "disk_direct_read_failed")).toMatch(/differ/);
		expect(text).not.toContain("result=bad");
		expect(kvOf(text, "disk_readback")).toBe("ok");
		expect(kvOf(text, "disk_verified_mib")).toBe("6");
		expect(kvOf(text, "disk_cache")).toBe("unverified");
	});

	test("... and with a cache drop that worked the usual read is proof", () => {
		tool("dd", directReadsGiveZeros);
		writeFileSync(join(dir, "drop"), "");
		conf({ DROP_CACHES: "1", DROP_FILE: join(dir, "drop") });
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_direct_read_failed")).toMatch(/differ/);
		expect(kvOf(text, "disk_readback")).toBe("ok");
		expect(kvOf(text, "disk_cache")).toBe("verified");
	});

	test("direct reads that fail only at the real block size (the probe of 4 KiB would pass) are not used either", () => {
		tool(
			"dd",
			`case "$*" in
*bs=1048576*iflag=direct*) echo "dd: error reading the file: Invalid argument" >&2; exit 1 ;;
esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_direct_read_failed")).toContain("Invalid argument");
		expect(kvOf(text, "disk_readback")).toBe("ok");
		expect(text).not.toContain("result=bad");
		expect(kvOf(text, "disk_cache")).toBe("unverified");
	});

	test("a disk that really holds less is still found when the direct reads are broken and the cache drop works", () => {
		writeFileSync(join(dir, "drop"), "");
		conf({ DROP_CACHES: "1", DROP_FILE: join(dir, "drop") });
		// the zero-answering direct read and, from the 4th file on, a write that lands on the start of the first file
		tool(
			"dd",
			`count="${dir}/dd.count"
case "$*" in
*iflag=direct*) exec /bin/dd if=/dev/zero bs=1048576 count=1 status=none ;;
*of=*/files/f[0-9]*)
	n=$(cat "$count" 2>/dev/null || echo 0)
	n=$((n + 1))
	echo $n >"$count"
	if [ $n -gt 3 ]; then exec /bin/dd of="${state}/files/f0" bs=1048576 conv=notrunc 2>/dev/null; fi ;;
esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_direct_read_failed")).toMatch(/differ/);
		expect(kvOf(text, "disk_readback")).toBe("bad");
		expect(kvOf(text, "disk_bad_kind")).toBe("mismatch");
		expect(text).toMatch(/^@@ kv file=0 mib=1 result=bad at=0$/m);
		expect(text).toMatch(/^@@ kv file=1 mib=1 result=ok$/m);
	});

	test("on ZFS even direct reads prove nothing: the ARC answers", () => {
		tool("dd", ddWithoutDirect(false));
		tool("stat", "echo zfs");
		request({ parts: "disk" });
		run();
		expect(kvOf(report(), "disk_fstype")).toBe("zfs");
		expect(kvOf(report(), "disk_direct")).toBe("1");
		expect(kvOf(report(), "disk_cache")).toBe("unverified");
	});
});

describe("a check that moves shows it", () => {
	test("the message of the disk part changes with every file, so a long test of a big slow disk can be told from a hung one", async () => {
		// each write takes a moment, so the status can be looked at between two files
		tool(
			"dd",
			`case "$*" in *of=*/files/f[0-9]*) sleep 0.4 ;; esac
exec /bin/dd "$@"`,
		);
		request({ parts: "disk" });
		const { exited } = runDetached();
		const seen = new Set<string>();
		let done = false;
		void exited.then(() => {
			done = true;
		});
		while (!done) {
			try {
				const m = status().message;
				if (m?.startsWith("Writing test files:")) seen.add(m);
			} catch {
				// the status is replaced at this moment
			}
			await new Promise((r) => setTimeout(r, 40));
		}
		expect([...seen].length).toBeGreaterThanOrEqual(3);
		expect(
			[...seen].every((m) =>
				/^Writing test files: [0-9]+ MiB of 6 MiB$/.test(m),
			),
		).toBe(true);
	});
});

/** Runs the script and collects every different status message that starts with `prefix` until it ends. */
async function messagesDuring(prefix: string): Promise<string[]> {
	const { exited } = runDetached();
	const seen = new Set<string>();
	let done = false;
	void exited.then(() => {
		done = true;
	});
	while (!done) {
		try {
			const m = status().message;
			if (m?.startsWith(prefix)) seen.add(m);
		} catch {
			// the status is replaced at this moment
		}
		await new Promise((r) => setTimeout(r, 40));
	}
	return [...seen];
}

describe("a long step with nothing finished still shows that it moves", () => {
	test("memtester inside one long test: the message follows its position, so the watchdog of neod does not stop a healthy memory test", async () => {
		writeFileSync(join(dir, "mode.memtester"), "positions");
		request({ parts: "memory" });
		const seen = (await messagesDuring("Testing memory: 0 of 18")).filter((m) =>
			m.includes("("),
		);
		// no test ended during the first seconds (the count stays 0), yet the message changed several times
		expect(seen.length).toBeGreaterThanOrEqual(3);
		for (const m of seen)
			expect(m).toMatch(
				/^Testing memory: 0 of 18 tests done \(Bit Flip, (setting|testing) [0-9]+\)$/,
			);
		expect(status().state).toBe("done");
	});

	test("a memtester that shows nothing new shows the same message (a hung one is still told from a working one)", async () => {
		writeFileSync(join(dir, "mode.memtester"), "hang");
		request({ parts: "memory" });
		const { child, exited } = runDetached();
		await until(
			() =>
				existsSync(join(dir, "memtester.args")) &&
				(status().message ?? "").startsWith("Testing memory: 0 of 18"),
			30_000,
		);
		const seen = new Set<string>();
		for (let i = 0; i < 40; i++) {
			seen.add(status().message ?? "");
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(seen.size).toBe(1);
		process.kill(-(child.pid as number), "SIGTERM");
		await exited;
	});

	test("the packages: the message follows what apt prints while it works", async () => {
		conf({ MISSING: "memtester" });
		tool(
			"apt-get",
			`echo "$@" >>"${dir}/apt.args"
case "$*" in *install*)
	echo "Get:1 http://deb.example.org/debian trixie/main memtester"
	sleep 1.5
	echo "Unpacking memtester"
	sleep 1.5
	: >"${state}/installed" ;;
esac
exit 0`,
		);
		request({ parts: "memory", install: "1" });
		const seen = await messagesDuring("Installing memtester:");
		expect(seen.some((m) => m.includes("Get:1 http://deb.example.org"))).toBe(
			true,
		);
		expect(seen.some((m) => m.includes("Unpacking memtester"))).toBe(true);
	});
});

describe("apt never writes into a pipe that can close", () => {
	// more output than the report keeps: a pipe that is cut would kill (or fail the writes of) apt-get half way through
	const chatty = (extra: string) => `echo "$@" >>"${dir}/apt.args"
case "$*" in *install*)
	i=0
	while [ $i -lt 4000 ]; do
		echo "Setting up some-library-$i (1.2.3-4) ..."
		i=$((i + 1))
	done
	: >"${state}/installed"
	${extra} ;;
esac
exit 0`;

	test("an installation that prints much more than the report keeps still ends well, and the report stays capped", () => {
		conf({ MISSING: "memtester" });
		tool("apt-get", chatty(`: >"${dir}/apt.finished"`));
		request({ parts: "memory", install: "1" });
		const r = run();
		expect(r.status).toBe(0);
		expect(existsSync(join(dir, "apt.finished"))).toBe(true);
		const text = report();
		expect(kvOf(text, "apt_exit")).toBe("0");
		const apt = /@@ begin raw apt\n([\s\S]*?)@@ end raw apt/.exec(text)?.[1];
		expect(apt?.length).toBeGreaterThan(30_000);
		expect(apt?.length).toBeLessThan(50_000);
		expect(status().state).toBe("done");
		// the temporary files of the installation are gone
		expect(existsSync(join(state, "apt.log"))).toBe(false);
		expect(existsSync(join(state, "apt.rc"))).toBe(false);
	});

	test("a failed installation names apt's own line in the failure message and in the report", () => {
		conf({ MISSING: "memtester" });
		tool(
			"apt-get",
			`case "$*" in *install*)
	echo "Reading package lists..."
	echo "E: Unable to locate package memtester"
	echo "E: Another line"
	exit 100 ;;
esac
exit 0`,
		);
		request({ parts: "memory", install: "1" });
		const r = run();
		expect(r.status).toBe(4);
		expect(status().state).toBe("failed");
		expect(status().message).toBe(
			"The packages could not be installed: E: Unable to locate package memtester",
		);
		expect(kvOf(report(), "apt_exit")).toBe("100");
		expect(kvOf(report(), "apt_error")).toBe(
			"E: Unable to locate package memtester",
		);
	});
});

describe("a wrong read is read again before a disk is called wrong", () => {
	test("the second read of a wrong file shows progress: a slow second read is not a frozen status", async () => {
		tool(
			"dd",
			`case "$*" in
*if=*/files/f1\\ *)
	n=$(cat "${dir}/f1.reads" 2>/dev/null || echo 0)
	echo $((n + 1)) >"${dir}/f1.reads"
	if [ "$n" -eq 0 ]; then exec /bin/dd if=/dev/zero bs=1048576 count=1 status=none; fi
	: >"${dir}/second.read"
	while [ ! -e "${dir}/release" ]; do sleep 0.1; done ;;
esac
${ddWithoutDirect(false)}`,
		);
		request({ parts: "disk" });
		const { exited } = runDetached();
		await until(() => existsSync(join(dir, "second.read")), 60_000);
		// the first read and the second read are both over before the file counts: the message has to say that it is read again
		expect(status().message).toMatch(
			/^Reading the test files back: file 1 again/,
		);
		writeFileSync(join(dir, "release"), "");
		await exited;
	}, 90_000);

	test("a direct read that is wrong once and right the second time is told as such (counted, not an error of the test, not a bad disk)", () => {
		tool(
			"dd",
			`case "$*" in
*if=*/files/f1\\ *iflag=direct*)
	n=$(cat "${dir}/f1.reads" 2>/dev/null || echo 0)
	echo $((n + 1)) >"${dir}/f1.reads"
	if [ "$n" -eq 0 ]; then exec /bin/dd if=/dev/zero bs=1048576 count=1 status=none; fi ;;
esac
${ddWithoutDirect(false)}`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_direct")).toBe("1");
		expect(text).not.toContain("result=bad");
		expect(kvOf(text, "disk_readback")).toBe("unstable");
		expect(kvOf(text, "disk_read_error")).toBeUndefined();
		expect(kvOf(text, "disk_rereads")).toBe("1");
		expect(kvOf(text, "disk_reread_ok")).toBe("1");
		expect(text).toMatch(/^@@ kv file=1 mib=1 result=reread$/m);
		expect(kvOf(text, "disk_bad_kind")).toBeUndefined();
	});

	test("a file that is wrong again is wrong: after a direct read that went wrong the second read is the usual one, with the cache dropped", () => {
		writeFileSync(join(dir, "drop"), "");
		conf({ DROP_CACHES: "1", DROP_FILE: join(dir, "drop") });
		// the third file is written empty (data that never arrived), and every read of it is written down
		tool(
			"dd",
			`count="${dir}/dd.count"
case "$*" in
*if=*/files/f2\\ *) echo "$*" >>"${dir}/f2.reads" ;;
*of=*/files/f[0-9]*)
	n=$(cat "$count" 2>/dev/null || echo 0)
	n=$((n + 1))
	echo $n >"$count"
	if [ $n -eq 3 ]; then cat >/dev/null; : >"${state}/files/f2"; exit 0; fi ;;
esac
${ddWithoutDirect(false)}`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_readback")).toBe("bad");
		expect(kvOf(text, "disk_bad_kind")).toBe("short");
		expect(kvOf(text, "disk_rereads")).toBe("1");
		expect(kvOf(text, "disk_reread_ok")).toBeUndefined();
		const reads = readFileSync(join(dir, "f2.reads"), "utf8")
			.trim()
			.split("\n");
		expect(reads).toHaveLength(2);
		expect(reads[0]).toContain("iflag=direct");
		expect(reads[1]).not.toContain("iflag=direct");
	});

	test("an error that comes again stays bad (an input/output error on both reads)", () => {
		tool(
			"dd",
			`case "$*" in *if=*/files/f1\\ *) echo "dd: error reading '${state}/files/f1': Input/output error" >&2; exit 1 ;; esac
${ddWithoutDirect(false)}`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_readback")).toBe("bad");
		expect(kvOf(text, "disk_bad_kind")).toBe("io_error");
		expect(kvOf(text, "disk_rereads")).toBe("1");
	});

	test("only the first wrong file is read again: a disk that is wrong everywhere is not read twice", () => {
		// from the 2nd file on every write lands on the first file: all later files are wrong
		tool(
			"dd",
			`count="${dir}/dd.count"
case "$*" in
*of=*/files/f[0-9]*)
	n=$(cat "$count" 2>/dev/null || echo 0)
	n=$((n + 1))
	echo $n >"$count"
	if [ $n -gt 1 ]; then cat >/dev/null; : >"${state}/files/f$((n - 1))"; exit 0; fi ;;
esac
${ddWithoutDirect(false)}`,
		);
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_readback")).toBe("bad");
		expect(kvOf(text, "disk_rereads")).toBe("1");
	});
});

describe("a disk test that did not write anything", () => {
	test("the free space goes between the plan and the first file: nothing was written and nothing is said to be read back", () => {
		writeFileSync(join(dir, "free_kb_later"), String(1024));
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_planned_mib")).toBe("6");
		expect(kvOf(text, "disk_written_mib")).toBe("0");
		expect(kvOf(text, "disk_stopped")).toBe("space");
		expect(kvOf(text, "disk_verified_mib")).toBe("0");
		expect(kvOf(text, "disk_readback")).toBe("none");
	});

	test("a missing openssl is its own reason", () => {
		conf({ MISSING: "openssl" });
		request({ parts: "disk" });
		run();
		expect(kvOf(report(), "disk_test")).toBe("skipped_no_openssl");
		expect(kvOf(report(), "disk_written_mib")).toBeUndefined();
	});

	test("the files of a big test are counted, not all named", () => {
		conf({ QUICK_MIB: "80", QUICK_RESERVE_MIB: "10", FLOOR_MIN_MIB: "4" });
		request({ parts: "disk" });
		run();
		const text = report();
		expect(kvOf(text, "disk_verified_mib")).toBe("80");
		expect(text.match(/^@@ kv file=\d+ mib=1 result=ok$/gm)).toHaveLength(64);
	});
});

describe("a cancel while the packages are installed", () => {
	test("does not cut apt off: the installation ends, then the check stops without testing anything", async () => {
		conf({ MISSING: "memtester" });
		// a slow installation that records how it ended (a TERM would stop it before the marker)
		tool(
			"apt-get",
			`echo "$@" >>"${dir}/apt.args"
case "$*" in *install*) sleep 2; : >"${state}/installed"; : >"${dir}/apt.finished" ;; esac
exit 0`,
		);
		request({ parts: "memory", install: "1" });
		const { child, exited } = runDetached();
		await until(() => existsSync(join(dir, "apt.args")));
		// what `systemctl stop` of a unit with KillMode=control-group used to do: TERM to everything of the unit
		process.kill(-(child.pid as number), "SIGTERM");
		const code = await exited;
		expect(code).toBe(143);
		expect(existsSync(join(dir, "apt.finished"))).toBe(true);
		expect(status().state).toBe("cancelled");
		expect(kvOf(report(), "apt_exit")).toBe("0");
		expect(kvOf(report(), "cancelled_after_install")).toBe("1");
		// the memory test did not start after the installation
		expect(existsSync(join(dir, "memtester.args"))).toBe(false);
		expect(files()).toEqual([]);
	}, 60_000);

	test("a TERM to the script alone (KillMode=mixed) waits for the installation as well", async () => {
		conf({ MISSING: "memtester" });
		tool(
			"apt-get",
			`echo "$@" >>"${dir}/apt.args"
case "$*" in *install*) sleep 2; : >"${state}/installed"; : >"${dir}/apt.finished" ;; esac
exit 0`,
		);
		request({ parts: "memory", install: "1" });
		const { child, exited } = runDetached();
		await until(() => existsSync(join(dir, "apt.args")));
		process.kill(child.pid as number, "SIGTERM");
		expect(await exited).toBe(143);
		expect(existsSync(join(dir, "apt.finished"))).toBe(true);
		expect(existsSync(join(dir, "memtester.args"))).toBe(false);
	}, 60_000);

	test("the TERM that ExecStop sends again and again during the installation changes nothing: apt ends, then the check stops", async () => {
		conf({ MISSING: "memtester" });
		tool(
			"apt-get",
			`echo "$@" >>"${dir}/apt.args"
case "$*" in *install*) sleep 3; : >"${state}/installed"; : >"${dir}/apt.finished" ;; esac
exit 0`,
		);
		request({ parts: "memory", install: "1" });
		const { child, exited } = runDetached();
		await until(() => existsSync(join(dir, "apt.args")));
		for (let i = 0; i < 4; i++) {
			process.kill(child.pid as number, "SIGTERM");
			await new Promise((r) => setTimeout(r, 400));
		}
		expect(await exited).toBe(143);
		expect(existsSync(join(dir, "apt.finished"))).toBe(true);
		expect(kvOf(report(), "apt_exit")).toBe("0");
		expect(kvOf(report(), "cancelled_after_install")).toBe("1");
		expect(existsSync(join(dir, "memtester.args"))).toBe(false);
		expect(existsSync(join(state, "cancel"))).toBe(false);
		expect(status().state).toBe("cancelled");
	}, 60_000);

	test("a TERM that comes after the installation ended is not lost either: the check does not go on to test", async () => {
		conf({ MISSING: "memtester" });
		// apt ends at once; the check then runs a memtester that hangs, and the TERM comes there
		writeFileSync(join(dir, "mode.memtester"), "hang");
		tool(
			"apt-get",
			`case "$*" in *install*) : >"${state}/installed" ;; esac
exit 0`,
		);
		request({ parts: "memory", install: "1" });
		const { child, exited } = runDetached();
		await until(() => existsSync(join(dir, "memtester.args")), 60_000);
		process.kill(child.pid as number, "SIGTERM");
		expect(await exited).toBe(143);
		expect(status().state).toBe("cancelled");
		expect(kvOf(report(), "cancelled_after_install")).toBeUndefined();
	}, 60_000);
});

describe("smartd is not left running by the installation", () => {
	const missingSmartctl = () => conf({ MISSING: "smartctl" });

	test("the check that brought smartmontools switches the service off again", () => {
		missingSmartctl();
		request({ parts: "disk", install: "1" });
		run();
		expect(readFileSync(join(dir, "systemctl.args"), "utf8")).toContain(
			"disable --now smartmontools.service",
		);
		expect(kvOf(report(), "smartd_disabled")).toBe("1");
	});

	test("a smartmontools that was there before is left as it was", () => {
		missingSmartctl();
		writeFileSync(join(dir, "smartd.loadstate"), "loaded");
		request({ parts: "disk", install: "1" });
		run();
		expect(readFileSync(join(dir, "systemctl.args"), "utf8")).not.toContain(
			"disable",
		);
	});

	test("nothing is switched off when smartmontools was not installed by this check", () => {
		conf({ MISSING: "fio" });
		request({ parts: "disk", install: "1" });
		run();
		expect(readFileSync(join(dir, "apt.args"), "utf8")).toContain(
			" install fio",
		);
		expect(existsSync(join(dir, "systemctl.args"))).toBe(false);
	});
});

describe("the files of a run are private", () => {
	test("the report, the status and the SMART text are 0600 whatever the caller's umask", () => {
		request({ parts: "cpu" });
		run();
		for (const name of ["report", "status"])
			expect(statSync(join(state, name)).mode & 0o777).toBe(0o600);
		request({ mode: "smart", parts: "" });
		run();
		expect(statSync(join(state, "smart.txt")).mode & 0o777).toBe(0o600);
	});
});

describe("a report that stays small", () => {
	test("sixteen big SMART readings and a long dmidecode still make a report the helper can hand on whole", () => {
		writeFileSync(
			join(dir, "scan.txt"),
			Array.from(
				{ length: 20 },
				(_, n) => `/dev/sd${String.fromCharCode(97 + n)} -d sat`,
			).join("\n"),
		);
		tool(
			"smartctl",
			`case "$1" in
--scan) cat "${dir}/scan.txt"; exit 0 ;;
esac
printf '{"smartctl":{"exit_status":0},"model_name":"'
head -c 50000 /dev/zero | tr '\\0' 'a'
printf '"}\\n'
exit 0`,
		);
		writeFileSync(
			join(dir, "dmidecode.txt"),
			`${"Memory Device\n\tSize: 8192 MB\n".repeat(8000)}`,
		);
		request({ parts: "memory,disk" });
		run();
		const size = statSync(join(state, "report")).size;
		expect(size).toBeLessThan(HWCHECK_REPORT_MAX_BYTES);
		const text = report();
		expect(text).toContain("@@ end done");
		expect(text).toContain("@@ end section disk");
		// the pieces that matter for a verdict are still all there
		expect(kvOf(text, "disk_readback")).toBe("ok");
		expect(kvOf(text, "memtester_exit")).toBe("0");
	}, 90_000);
});

describe("the next boot", () => {
	test("removes the test files a power cut left, and says the check stopped unexpectedly", () => {
		mkdirSync(join(state, "files"));
		writeFileSync(join(state, "files", "f0"), "x".repeat(1000));
		writeFileSync(
			join(state, "status"),
			"state=running\nrun=0123456789abcdef\npart=disk\npercent=40\nmessage=Writing test files\nstarted=100\nended=0\n",
		);
		const r = run("boot-cleanup");
		expect(r.status).toBe(0);
		expect(existsSync(join(state, "files"))).toBe(false);
		expect(status().state).toBe("failed");
		expect(status().message).toContain("stopped unexpectedly");
	});

	test("does nothing while the check unit itself is up", () => {
		mkdirSync(join(state, "files"));
		writeFileSync(join(state, "files", "f0"), "x");
		writeFileSync(join(dir, "unit.active"), "activating");
		expect(run("boot-cleanup").status).toBe(0);
		expect(existsSync(join(state, "files", "f0"))).toBe(true);
	});
});
