import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AGENT_MAX_LINE_BYTES,
	HELPER_OPS,
	HWCHECK_REPORT_MAX_BYTES,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { APT_UNIT_FILES } from "./apt.js";
import { createHwcheckModule, HWCHECK_TOOLS, HWCHECK_UNIT } from "./hwcheck.js";
import type { ChildCall, RunChild } from "./limits.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";

let dir: string;
let toolDir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-hwcheck-helper-"));
	toolDir = mkdtempSync(join(tmpdir(), "neo-hwcheck-tools-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(toolDir, { recursive: true, force: true });
});

const tools = () => ({
	fio: join(toolDir, "fio"),
	memtester: join(toolDir, "memtester"),
	smartmontools: join(toolDir, "smartctl"),
	sysbench: join(toolDir, "sysbench"),
});
function install(...names: Array<keyof ReturnType<typeof tools>>): void {
	for (const name of names) {
		const file = tools()[name];
		writeFileSync(file, "#!/bin/sh\n");
		chmodSync(file, 0o755);
	}
}
const installAll = () =>
	install("fio", "memtester", "smartmontools", "sysbench");

/** A pretend systemd for the check's unit, the apt units and neo-update. `onStart` plays the script. */
function fakeSystemd() {
	const calls: string[][] = [];
	const active = new Set<string>();
	let failRestart = false;
	let failShow = false;
	let failKill = false;
	let rejectKill = false;
	let onStart: (() => void) | undefined;
	const run: RunChild = async (call: ChildCall) => {
		expect(call.file).toBe("/usr/bin/systemctl");
		const args = call.args.filter(
			(a) => !a.startsWith("--no-pager") && a !== "--no-ask-password",
		);
		calls.push(args);
		if (args[0] === "show") {
			if (failShow) return { code: 1, stdout: "" };
			const names = args.slice(args.indexOf("--") + 1);
			return {
				code: 0,
				stdout: names
					.map((n) =>
						[
							`Id=${n}`,
							"LoadState=loaded",
							`ActiveState=${active.has(n) ? "active" : "inactive"}`,
							`SubState=${active.has(n) ? "running" : "dead"}`,
						].join("\n"),
					)
					.join("\n\n"),
			};
		}
		if (args[0] === "restart") {
			if (failRestart) return { code: 1, stdout: "" };
			active.add(HWCHECK_UNIT);
			onStart?.();
			return { code: 0, stdout: "" };
		}
		if (args[0] === "stop") {
			active.delete(args[args.length - 1] as string);
			return { code: 0, stdout: "" };
		}
		if (args[0] === "kill") {
			if (rejectKill) throw new Error("systemctl did not finish in time");
			return { code: failKill ? 5 : 0, stdout: "" };
		}
		return { code: 1, stdout: "" };
	};
	return {
		run,
		calls,
		active,
		set failRestart(v: boolean) {
			failRestart = v;
		},
		set failKill(v: boolean) {
			failKill = v;
		},
		set rejectKill(v: boolean) {
			rejectKill = v;
		},
		set failShow(v: boolean) {
			failShow = v;
		},
		set onStart(fn: (() => void) | undefined) {
			onStart = fn;
		},
		starts: () => calls.filter((c) => c[0] === "restart"),
		stops: () => calls.filter((c) => c[0] === "stop"),
		kills: () => calls.filter((c) => c[0] === "kill"),
	};
}

function make(sd = fakeSystemd(), extra: { smartWaitMs?: number } = {}) {
	const module = createHwcheckModule({
		run: sd.run,
		dir,
		tools: tools(),
		sleep: async () => {},
		pollMs: 1,
		...extra,
	});
	return { sd, ops: module.ops };
}

const START = {
	run: "0123456789abcdef",
	parts: ["memory", "disk"] as Array<"memory" | "disk" | "cpu">,
	disk: "quick" as const,
	install: false,
};
const file = (name: string) => readFileSync(join(dir, name), "utf8");

function statusFile(o: Record<string, string>) {
	writeFileSync(
		join(dir, "status"),
		`${Object.entries({
			state: "running",
			run: "0123456789abcdef",
			part: "",
			percent: "0",
			message: "",
			started: "1800000000",
			ended: "0",
			...o,
		})
			.map(([k, v]) => `${k}=${v}`)
			.join("\n")}\n`,
	);
}

describe("hwcheck.start", () => {
	test("writes the five-line request and starts the one fixed unit", async () => {
		installAll();
		const { sd, ops } = make();
		expect(await ops["hwcheck.start"](START)).toEqual({ ok: true });
		expect(file("request")).toBe(
			"run=0123456789abcdef\nmode=check\nparts=memory,disk\ndisk=quick\ninstall=0\n",
		);
		expect(statSync(join(dir, "request")).mode & 0o777).toBe(0o600);
		expect(sd.starts()).toEqual([
			["restart", "--no-block", "--", HWCHECK_UNIT],
		]);
		// no temporary file is left in the folder
		expect(readdirSync(dir)).toEqual(["request"]);
	});

	test("old outputs are removed first, so a new run never shows the last one's report", async () => {
		installAll();
		statusFile({ state: "done" });
		writeFileSync(join(dir, "report"), "old");
		writeFileSync(join(dir, "smart.txt"), "old");
		const { ops } = make();
		await ops["hwcheck.start"](START);
		expect(existsSync(join(dir, "status"))).toBe(false);
		expect(existsSync(join(dir, "report"))).toBe(false);
		expect(existsSync(join(dir, "smart.txt"))).toBe(false);
	});

	test("the install flag reaches the request only as 0 or 1", async () => {
		installAll();
		const { ops } = make();
		await ops["hwcheck.start"]({ ...START, install: true });
		expect(file("request")).toContain("install=1\n");
	});

	test("refuses while neod is being updated, and writes nothing", async () => {
		installAll();
		const { sd, ops } = make();
		sd.active.add("neo-update.service");
		await expect(ops["hwcheck.start"](START)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("being updated"),
		});
		expect(existsSync(join(dir, "request"))).toBe(false);
		expect(sd.starts()).toEqual([]);
	});

	test.each(Object.values(APT_UNIT_FILES))(
		"refuses while %s runs",
		async (unit) => {
			installAll();
			const { sd, ops } = make();
			sd.active.add(unit);
			await expect(ops["hwcheck.start"](START)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(sd.starts()).toEqual([]);
		},
	);

	test("one check per box at a time", async () => {
		installAll();
		const { sd, ops } = make();
		sd.active.add(HWCHECK_UNIT);
		await expect(ops["hwcheck.start"](START)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("already running"),
		});
		expect(sd.starts()).toEqual([]);
	});

	test("two starts at once: the second finds the first running", async () => {
		installAll();
		const { ops } = make();
		const results = await Promise.allSettled([
			ops["hwcheck.start"](START),
			ops["hwcheck.start"]({ ...START, run: "fedcba9876543210" }),
		]);
		expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
		expect(file("request")).toContain("run=0123456789abcdef");
	});

	test("a missing package is a refusal that names it, unless the owner agreed", async () => {
		install("fio", "smartmontools");
		const { sd, ops } = make();
		await expect(ops["hwcheck.start"](START)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("memtester"),
		});
		expect(existsSync(join(dir, "request"))).toBe(false);
		expect(sd.starts()).toEqual([]);
		await expect(
			ops["hwcheck.start"]({ ...START, install: true }),
		).resolves.toEqual({ ok: true });
	});

	test("a package that the chosen parts do not need is not asked for", async () => {
		install("memtester");
		const { ops } = make();
		await expect(
			ops["hwcheck.start"]({ ...START, parts: ["memory"] }),
		).resolves.toEqual({ ok: true });
	});

	test("systemd that does not answer is a refusal, not a guess", async () => {
		installAll();
		const { sd, ops } = make();
		sd.failShow = true;
		await expect(ops["hwcheck.start"](START)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(sd.starts()).toEqual([]);
	});

	test("a unit that cannot be started says to run the installer again", async () => {
		installAll();
		const { sd, ops } = make();
		sd.failRestart = true;
		await expect(ops["hwcheck.start"](START)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("installer"),
		});
	});

	test("the operation's own schema refuses anything but enums, a run id and two flags", async () => {
		installAll();
		const handlers = createOps({
			...defaultOpsDeps(() => "test"),
			hwcheck: { run: fakeSystemd().run, dir, tools: tools() },
		});
		const bad: unknown[] = [
			{ ...START, parts: ["network"] },
			{ ...START, parts: ["disk;rm"] },
			{ ...START, parts: [] },
			{ ...START, disk: "everything" },
			{ ...START, run: "../../etc" },
			{ ...START, run: "0123456789ABCDEF" },
			{ ...START, install: "yes" },
			{ ...START, cmd: "touch /x" },
			{ ...START, path: "/etc" },
		];
		for (const args of bad) {
			await expect(
				runOp(handlers, "hwcheck.start", args),
			).rejects.toBeInstanceOf(NeoError);
		}
		expect(existsSync(join(dir, "request"))).toBe(false);
		expect(HELPER_OPS["hwcheck.start"].args.safeParse(START).success).toBe(
			true,
		);
	});
});

describe("hwcheck.status", () => {
	test("idle when nothing was run, with the packages that are missing", async () => {
		install("fio");
		const { ops } = make();
		const s = await ops["hwcheck.status"]({});
		expect(s).toMatchObject({
			state: "idle",
			run: null,
			part: null,
			percent: 0,
			startedAt: null,
			report: null,
		});
		expect(s.missing).toEqual(["memtester", "smartmontools", "sysbench"]);
	});

	test("running: the unit is active, the script's progress is shown, no report yet", async () => {
		installAll();
		const { sd, ops } = make();
		sd.active.add(HWCHECK_UNIT);
		statusFile({ part: "memory", percent: "37", message: "Testing memory" });
		writeFileSync(join(dir, "report"), "@@ partial\n");
		const s = await ops["hwcheck.status"]({});
		expect(s).toMatchObject({
			state: "running",
			run: "0123456789abcdef",
			part: "memory",
			percent: 37,
			message: "Testing memory",
			startedAt: 1_800_000_000_000,
			endedAt: null,
			report: null,
		});
	});

	test("done: hands out the report, 100 percent and the end time", async () => {
		installAll();
		const { ops } = make();
		statusFile({
			state: "done",
			percent: "100",
			ended: "1800000600",
			message: "Finished",
		});
		writeFileSync(join(dir, "report"), "@@ neo-hwcheck 1\n@@ end done\n");
		const s = await ops["hwcheck.status"]({});
		expect(s.state).toBe("done");
		expect(s.percent).toBe(100);
		expect(s.endedAt).toBe(1_800_000_600_000);
		expect(s.report).toBe("@@ neo-hwcheck 1\n@@ end done\n");
	});

	test("cancelled and failed are shown as they are, with their report", async () => {
		installAll();
		const { ops } = make();
		statusFile({ state: "cancelled", message: "Cancelled" });
		writeFileSync(join(dir, "report"), "x\n");
		expect((await ops["hwcheck.status"]({})).state).toBe("cancelled");
		statusFile({ state: "failed", message: "Needs fio; install it first" });
		expect(await ops["hwcheck.status"]({})).toMatchObject({
			state: "failed",
			message: "Needs fio; install it first",
		});
	});

	test("a script that said running but whose unit is gone has failed", async () => {
		installAll();
		const { ops } = make();
		statusFile({ state: "running", part: "disk", percent: "40" });
		const s = await ops["hwcheck.status"]({});
		expect(s.state).toBe("failed");
		expect(s.message).toContain("stopped unexpectedly");
		expect(s.part).toBeNull();
	});

	test("the report is bounded, cut at a line, and has no control characters", async () => {
		installAll();
		const { ops } = make();
		statusFile({ state: "done" });
		const line = `${"x".repeat(99)}\n`;
		writeFileSync(
			join(dir, "report"),
			`${line.repeat(20_000)}\u0007bell\u001b[31m`,
		);
		const s = await ops["hwcheck.status"]({});
		expect(s.report?.length).toBeLessThanOrEqual(HWCHECK_REPORT_MAX_BYTES);
		expect(s.report?.endsWith("\n")).toBe(true);
		// a report of quotes and line ends, which the JSON of the agent line doubles, still fits that line (one MiB)
		writeFileSync(join(dir, "report"), `"\n`.repeat(HWCHECK_REPORT_MAX_BYTES));
		const wire = JSON.stringify({
			ok: true,
			result: await ops["hwcheck.status"]({}),
		});
		expect(Buffer.byteLength(wire)).toBeLessThan(AGENT_MAX_LINE_BYTES);
		writeFileSync(
			join(dir, "report"),
			`${line.repeat(20_000)}\u0007bell\u001b[31m`,
		);
		writeFileSync(join(dir, "report"), "a\u0007b\u001b[31mc\n");
		expect((await ops["hwcheck.status"]({})).report).toBe("a b [31mc\n");
	});

	test("a linked status or report is not followed", async () => {
		installAll();
		const { ops } = make();
		const secret = join(dir, "secret.txt");
		writeFileSync(secret, "state=done\nrun=0123456789abcdef\n");
		symlinkSync(secret, join(dir, "status"));
		const s = await ops["hwcheck.status"]({});
		expect(s.state).toBe("idle");
		expect(s.run).toBeNull();
	});

	test("hostile values in the status file are dropped or cut", async () => {
		installAll();
		const { ops } = make();
		writeFileSync(
			join(dir, "status"),
			`state=exploding\nrun=../../x\npart=a b\npercent=9999\nmessage=${"m".repeat(500)}\nstarted=-5\nended=abc\n`,
		);
		const s = await ops["hwcheck.status"]({});
		expect(s.run).toBeNull();
		expect(s.part).toBeNull();
		expect(s.percent).toBeLessThanOrEqual(100);
		expect(s.message.length).toBeLessThanOrEqual(200);
		expect(s.startedAt).toBeNull();
		expect(s.state).toBe("failed");
	});
});

describe("hwcheck.cancel", () => {
	test("stops the unit; its script removes the test files", async () => {
		installAll();
		const { sd, ops } = make();
		sd.active.add(HWCHECK_UNIT);
		expect(await ops["hwcheck.cancel"]({})).toEqual({ ok: true });
		expect(sd.stops()).toEqual([["stop", "--no-block", "--", HWCHECK_UNIT]]);
	});

	test("with nothing running it is fine and stops nothing", async () => {
		const { sd, ops } = make();
		expect(await ops["hwcheck.cancel"]({})).toEqual({ ok: true });
		expect(sd.stops()).toEqual([]);
		expect(sd.kills()).toEqual([]);
	});

	test("every cancel sends the TERM itself too, to the script alone: a stop that is under way is not made again by `stop`", async () => {
		installAll();
		const { sd, ops } = make();
		for (let i = 0; i < 3; i++) {
			sd.active.add(HWCHECK_UNIT);
			expect(await ops["hwcheck.cancel"]({})).toEqual({ ok: true });
		}
		expect(sd.kills()).toEqual([
			["kill", "--kill-whom=main", "--signal=TERM", "--", HWCHECK_UNIT],
			["kill", "--kill-whom=main", "--signal=TERM", "--", HWCHECK_UNIT],
			["kill", "--kill-whom=main", "--signal=TERM", "--", HWCHECK_UNIT],
		]);
	});

	test("a TERM that finds no unit any more (it ended in between) is not a failed cancel", async () => {
		installAll();
		const { sd, ops } = make();
		sd.active.add(HWCHECK_UNIT);
		sd.failKill = true;
		expect(await ops["hwcheck.cancel"]({})).toEqual({ ok: true });
	});

	test("a TERM whose systemctl does not answer (the call rejects) is not a failed cancel either", async () => {
		installAll();
		const { sd, ops } = make();
		sd.active.add(HWCHECK_UNIT);
		sd.rejectKill = true;
		expect(await ops["hwcheck.cancel"]({})).toEqual({ ok: true });
		expect(sd.stops().length).toBe(1);
	});
});

describe("smart.read", () => {
	test("runs the unit in smart mode, waits, and hands out the drives' text", async () => {
		installAll();
		const sd = fakeSystemd();
		sd.onStart = () => {
			const request = file("request");
			expect(request).toMatch(
				/^run=[a-f0-9]{16}\nmode=smart\nparts=\ndisk=quick\ninstall=0\n$/,
			);
			const run = /run=([a-f0-9]{16})/.exec(request)?.[1] as string;
			writeFileSync(
				join(dir, "smart.txt"),
				"@@ begin smart /dev/sda\n| {}\n@@ end smart /dev/sda\n",
			);
			statusFile({ state: "done", run });
			sd.active.delete(HWCHECK_UNIT);
		};
		const { ops } = make(sd);
		const result = await ops["smart.read"]({});
		expect(result.text).toContain("@@ begin smart /dev/sda");
		expect(result.truncated).toBe(false);
		expect(sd.starts()).toHaveLength(1);
	});

	test("a failed reading says why, in the script's own words", async () => {
		installAll();
		const sd = fakeSystemd();
		sd.onStart = () => {
			const run = /run=([a-f0-9]{16})/.exec(file("request"))?.[1] as string;
			statusFile({
				state: "failed",
				run,
				message: "Needs smartmontools; install it first",
			});
			sd.active.delete(HWCHECK_UNIT);
		};
		const { ops } = make(sd);
		await expect(ops["smart.read"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "Needs smartmontools; install it first",
		});
	});

	test("never installs: no smartmontools is a refusal before anything starts", async () => {
		install("fio", "memtester", "sysbench");
		const { sd, ops } = make();
		await expect(ops["smart.read"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("smartmontools"),
		});
		expect(sd.starts()).toEqual([]);
		expect(existsSync(join(dir, "request"))).toBe(false);
	});

	test("refuses while a check runs or neod updates", async () => {
		installAll();
		const { sd, ops } = make();
		sd.active.add(HWCHECK_UNIT);
		await expect(ops["smart.read"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		sd.active.clear();
		sd.active.add("neo-update.service");
		await expect(ops["smart.read"]({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(sd.starts()).toEqual([]);
	});

	test("a unit that never answers is stopped after the wait", async () => {
		installAll();
		let t = 0;
		const sd = fakeSystemd();
		const module = createHwcheckModule({
			run: sd.run,
			dir,
			tools: tools(),
			sleep: async () => {},
			pollMs: 1,
			smartWaitMs: 100,
			now: () => (t += 60),
		});
		await expect(module.ops["smart.read"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("too long"),
		});
		expect(sd.stops()).toHaveLength(1);
	});

	test("the readings are bounded", async () => {
		installAll();
		const sd = fakeSystemd();
		sd.onStart = () => {
			const run = /run=([a-f0-9]{16})/.exec(file("request"))?.[1] as string;
			writeFileSync(
				join(dir, "smart.txt"),
				`${"y".repeat(99)}\n`.repeat(10_000),
			);
			statusFile({ state: "done", run });
			sd.active.delete(HWCHECK_UNIT);
		};
		const { ops } = make(sd);
		const result = await ops["smart.read"]({});
		expect(result.text.length).toBeLessThanOrEqual(512 * 1024);
		expect(result.truncated).toBe(true);
	});
});

describe("the default tool paths", () => {
	test("are the fixed places of the Debian packages", () => {
		expect(HWCHECK_TOOLS).toEqual({
			fio: "/usr/bin/fio",
			memtester: "/usr/sbin/memtester",
			smartmontools: "/usr/sbin/smartctl",
			sysbench: "/usr/bin/sysbench",
		});
		mkdirSync(join(dir, "x"));
	});
});
