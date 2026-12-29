import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	openSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_OPS, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LIMITS } from "./limits.js";
import {
	createOps,
	defaultOpsDeps,
	type OpsDeps,
	runOp,
	runTool,
	type ToolCall,
	tailOf,
} from "./ops.js";
import { openConfined, procResolveFd } from "./paths.js";
import { defaultProcDeps } from "./proc.js";

let dir: string;
let logs: string;
let images: string;
beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-helper-ops-")));
	logs = join(dir, "logs");
	images = join(dir, "images");
	mkdirSync(logs);
	mkdirSync(images);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Where the open file is, as /proc would say, built from what the test opened (no /proc off Linux). */
const resolver =
	(root: string) =>
	async (_fd: number): Promise<string> =>
		root;

function make(over: Partial<OpsDeps> = {}, expectFile?: string) {
	const deps: OpsDeps = {
		...defaultOpsDeps(() => "1.2.3"),
		logRoot: logs,
		imageRoot: images,
		// Default: the descriptor's path is whatever the test names; most tests name the file they just made.
		resolveFd: async () => expectFile ?? "",
		...over,
	};
	return { deps, ops: createOps(deps) };
}

const logFile = (name: string, text: string) =>
	writeFileSync(join(logs, `${name}.log`), text);

describe("qemu.log.tail", () => {
	const ops = (name: string, over: Partial<OpsDeps> = {}) =>
		make(over, join(logs, `${name}.log`)).ops;

	test("the tail is the last N lines", async () => {
		logFile("vm1", "one\ntwo\nthree\nfour\n");
		expect(
			await ops("vm1")["qemu.log.tail"]({ domain: "vm1", lines: 2 }),
		).toEqual({
			lines: ["three", "four"],
			truncated: true,
		});
		expect(
			await ops("vm1")["qemu.log.tail"]({ domain: "vm1", lines: 10 }),
		).toEqual({
			lines: ["one", "two", "three", "four"],
			truncated: false,
		});
	});

	test("at most the window is read: older lines never show, the cut line is dropped", async () => {
		const lines = Array.from(
			{ length: 5000 },
			(_, i) => `line-${String(i).padStart(5, "0")}`,
		);
		logFile("big", `${lines.join("\n")}\n`);
		const out = await ops("big", {
			limits: { ...LIMITS, logWindowBytes: 1000 },
		})["qemu.log.tail"]({ domain: "big", lines: 2000 });
		expect(out.truncated).toBe(true);
		expect(out.lines.at(-1)).toBe("line-04999");
		// 1000 bytes = about 90 lines of 11 bytes; the first one is cut in the middle and not shown
		expect(out.lines.length).toBeLessThan(95);
		expect(out.lines.length).toBeGreaterThan(80);
		expect(out.lines[0]).toMatch(/^line-0\d{4}$/);
		expect(out.lines).not.toContain("line-00000");
	});

	test("a PEM block in the log is redacted", async () => {
		logFile(
			"k",
			[
				"before",
				"-----BEGIN OPENSSH PRIVATE KEY-----",
				"b3BlbnNzaC1rZXktdjEAAAAABG5vbmU",
				"-----END OPENSSH PRIVATE KEY-----",
				"password=hunter2hunter2 after",
			].join("\n"),
		);
		const out = await ops("k")["qemu.log.tail"]({ domain: "k", lines: 50 });
		const text = out.lines.join("\n");
		expect(text).toContain("[redacted]");
		expect(text).not.toContain("b3BlbnNzaC1r");
		expect(text).not.toContain("hunter2hunter2");
		expect(text).toContain("before");
	});

	test("the body of a key whose BEGIN line fell out of the window is dropped too", () => {
		const out = tailOf(
			"cut-line\nAAAABBBBCCCC\nDDDDEEEE\n-----END RSA PRIVATE KEY-----\nafter\n",
			true,
			50,
			2000,
		);
		expect(out.lines).toEqual(["after"]);
		expect(out.truncated).toBe(true);
	});

	test("control characters become spaces and long lines are cut", async () => {
		logFile("c", `a\u001b[31mred\u0000\r\n${"x".repeat(5000)}\n`);
		const out = await ops("c")["qemu.log.tail"]({ domain: "c", lines: 5 });
		expect(out.lines[0]).toBe("a [31mred");
		expect(out.lines[1]).toHaveLength(LIMITS.logLineChars);
	});

	test("a machine without a log is NOT_FOUND", async () => {
		await expect(
			ops("none")["qemu.log.tail"]({ domain: "none", lines: 5 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a symlinked log is refused, also one that points at a real file", async () => {
		writeFileSync(join(dir, "outside.txt"), "root:x:0:0\n");
		symlinkSync(join(dir, "outside.txt"), join(logs, "evil.log"));
		await expect(
			ops("evil")["qemu.log.tail"]({ domain: "evil", lines: 5 }),
		).rejects.toMatchObject({ code: "INVALID" });
		logFile("real", "ok\n");
		symlinkSync(join(logs, "real.log"), join(logs, "alias.log"));
		await expect(
			ops("alias")["qemu.log.tail"]({ domain: "alias", lines: 5 }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a log outside the directory via realpath is refused", async () => {
		logFile("vm1", "secret\n");
		// the descriptor's real path says it is somewhere else
		const { ops: o } = make({}, join(dir, "elsewhere", "vm1.log"));
		await expect(
			o["qemu.log.tail"]({ domain: "vm1", lines: 5 }),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		const { ops: o2 } = make({
			resolveFd: async () => {
				throw new Error("no /proc");
			},
		});
		await expect(
			o2["qemu.log.tail"]({ domain: "vm1", lines: 5 }),
		).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("a directory or a fifo called <domain>.log is not read", async () => {
		mkdirSync(join(logs, "d.log"));
		await expect(
			ops("d")["qemu.log.tail"]({ domain: "d", lines: 5 }),
		).rejects.toMatchObject({ code: "INVALID" });
		const made = spawnSync("mkfifo", [join(logs, "f.log")]);
		if (made.status === 0)
			// opened without blocking, then refused: the helper does not hang on it
			await expect(
				ops("f")["qemu.log.tail"]({ domain: "f", lines: 5 }),
			).rejects.toMatchObject({ code: "INVALID" });
	});

	test("names that are not one path component never reach the file system", async () => {
		for (const name of ["../x", "a/b", "..", ".", "a\u0000b", ""])
			await expect(
				openConfined(logs, name, ".log", resolver("")),
			).rejects.toBeInstanceOf(NeoError);
	});

	test.skipIf(process.platform !== "linux")(
		"the real /proc check accepts a file inside the directory",
		async () => {
			logFile("vm1", "hello\n");
			const file = await openConfined(logs, "vm1", ".log", procResolveFd);
			expect(file.size).toBe(6);
			await file.handle.close();
			const { ops: o } = make({ resolveFd: procResolveFd });
			expect(await o["qemu.log.tail"]({ domain: "vm1", lines: 3 })).toEqual({
				lines: ["hello"],
				truncated: false,
			});
		},
	);
});

describe("qemu-img.info", () => {
	const QCOW2 = Buffer.concat([
		Buffer.from([0x51, 0x46, 0x49, 0xfb]),
		Buffer.alloc(100),
	]);
	const sample = JSON.stringify({
		format: "qcow2",
		"virtual-size": 64424509440,
		"actual-size": 1234567,
		"backing-filename": "/var/lib/libvirt/images/neo-vms/base.qcow2",
		snapshots: [
			{
				name: "before",
				"vm-state-size": 2048,
				"date-sec": 1793000000,
				"date-nsec": 5,
			},
			{ name: "bad\nname", "date-sec": 1 },
		],
	});

	function withTool(file: string, content: Buffer, stdout = sample) {
		writeFileSync(join(images, file), content);
		const calls: ToolCall[] = [];
		const { ops } = make(
			{
				runTool: async (call) => {
					calls.push(call);
					return stdout;
				},
			},
			join(images, file),
		);
		return { ops, calls };
	}

	test("qemu-img gets -f from the magic and never probes", async () => {
		const q = withTool("a.qcow2", QCOW2);
		const info = await q.ops["qemu-img.info"]({
			pool: "neo-vms",
			volume: "a.qcow2",
		});
		expect(q.calls).toHaveLength(1);
		const call = q.calls[0] as ToolCall;
		expect(call.file).toBe("/usr/bin/prlimit");
		expect(call.args).toEqual([
			"--as=1073741824",
			"--cpu=30",
			"--",
			"/usr/bin/qemu-img",
			"info",
			"-U",
			"--output=json",
			"-f",
			"qcow2",
			"/dev/fd/3",
		]);
		expect(call.timeoutMs).toBe(30_000);
		expect(call.maxOutputBytes).toBe(1024 * 1024);
		expect(info).toEqual({
			format: "qcow2",
			virtualSize: 64424509440,
			actualSize: 1234567,
			backing: true,
			snapshots: [
				{ name: "before", vmStateSize: 2048, createdAt: 1793000000000 },
				{ name: "bad name", vmStateSize: 0, createdAt: 1000 },
			],
		});

		const raw = withTool("b.img", Buffer.from("not a qcow2 header at all"));
		await raw.ops["qemu-img.info"]({ pool: "neo-vms", volume: "b.img" });
		const args = (raw.calls[0] as ToolCall).args;
		expect(args[args.indexOf("-f") + 1]).toBe("raw");
	});

	test("a raw disk that a guest made to look like qcow2 is described as qcow2, only described", async () => {
		const q = withTool("g.img", QCOW2);
		const info = await q.ops["qemu-img.info"]({
			pool: "neo-vms",
			volume: "g.img",
		});
		expect(info.format).toBe("qcow2");
	});

	test("an answer that is not what qemu-img prints is INVALID", async () => {
		for (const out of ["not json", "[]", '{"virtual-size": "big"}', "{}"]) {
			const q = withTool("a.qcow2", QCOW2, out);
			await expect(
				q.ops["qemu-img.info"]({ pool: "neo-vms", volume: "a.qcow2" }),
			).rejects.toMatchObject({ code: "INVALID" });
		}
	});

	test("a missing image is NOT_FOUND and a symlink is refused", async () => {
		const { ops } = make({}, join(images, "none"));
		await expect(
			ops["qemu-img.info"]({ pool: "neo-vms", volume: "none" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		symlinkSync("/etc/passwd", join(images, "link.qcow2"));
		await expect(
			ops["qemu-img.info"]({ pool: "neo-vms", volume: "link.qcow2" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the volume is checked by the schema before any file is opened", async () => {
		const { ops } = make();
		await expect(
			runOp(ops, "qemu-img.info", { pool: "neo-vms", volume: "../x" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			runOp(ops, "qemu-img.info", { pool: "neo-iso", volume: "x" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("runTool", () => {
	test("a program that hangs is killed after the limit", async () => {
		writeFileSync(join(dir, "f"), "x");
		const started = Date.now();
		await expect(
			runTool({
				file: "/bin/sleep",
				args: ["30"],
				fd: openSync(join(dir, "f"), "r"),
				timeoutMs: 200,
				maxOutputBytes: 100,
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(Date.now() - started).toBeLessThan(5000);
	});

	test("too much output stops the program", async () => {
		writeFileSync(join(dir, "f"), "x");
		await expect(
			runTool({
				file: "/usr/bin/yes",
				args: [],
				fd: openSync(join(dir, "f"), "r"),
				timeoutMs: 5000,
				maxOutputBytes: 1000,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the file arrives as fd 3, argv is not a shell, and the environment is minimal", async () => {
		writeFileSync(join(dir, "f"), "from-fd-3");
		const out = await runTool({
			file: "/bin/sh",
			args: [
				"-c",
				'cat /dev/fd/3; echo; echo "$HOME|$SECRET"; echo $0',
				"$(touch pwned)",
			],
			fd: openSync(join(dir, "f"), "r"),
			timeoutMs: 5000,
			maxOutputBytes: 1000,
		});
		expect(out).toContain("from-fd-3");
		expect(out).toContain("|\n");
		expect(out).toContain("$(touch pwned)");
	});

	test("a non-zero exit is INVALID without the program's own words", async () => {
		writeFileSync(join(dir, "f"), "x");
		await expect(
			runTool({
				file: "/bin/sh",
				args: ["-c", "echo secret-path /etc >&2; exit 3"],
				fd: openSync(join(dir, "f"), "r"),
				timeoutMs: 5000,
				maxOutputBytes: 1000,
			}),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "qemu-img could not read that image",
		});
	});
});

describe("helper.ping", () => {
	test("answers the version it was given", async () => {
		const { ops } = make();
		expect(await ops["helper.ping"]({})).toEqual({
			version: "1.2.3",
			startedAt: expect.any(Number),
			atWork: [],
		});
	});

	test("and says when this process started, not when it was asked", async () => {
		const { ops } = make();
		const first = await ops["helper.ping"]({});
		const second = await ops["helper.ping"]({});
		expect(second.startedAt).toBe(first.startedAt);
		expect(first.startedAt).toBeLessThanOrEqual(Date.now());
	});
});

describe("what acts on the whole host", () => {
	test("is refused by a helper that was not started as one: no test can restart this computer", async () => {
		const ops = createOps(defaultOpsDeps(() => "1.2.3"));
		for (const call of [
			() => ops["system.reboot"]({}),
			() => ops["system.poweroff"]({}),
			() => ops["service.restart"]({ service: "caddy" }),
			() => ops["journal.boots"]({}),
			() => ops["journal.read"]({ source: "helper", priority: 7, limit: 1 }),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("proc.top", () => {
	/** Ops over an empty /proc: the arguments are what is under test here. */
	const procOps = () => {
		mkdirSync(join(dir, "proc"));
		return make({
			proc: {
				...defaultProcDeps(),
				procRoot: join(dir, "proc"),
				passwdFile: join(dir, "passwd"),
				sleep: async () => {},
			},
		}).ops;
	};

	test("answers with the shape of the schema from a bare /proc", async () => {
		const answer = await runOp(procOps(), "proc.top", {
			sort: "mem",
			limit: 5,
		});
		expect(answer.result).toMatchObject({
			sort: "mem",
			processes: [],
			totalProcesses: 0,
		});
	});

	test.each([
		["no arguments", undefined],
		["a limit of 0", { sort: "cpu", limit: 0 }],
		["a limit above 100", { sort: "cpu", limit: 101 }],
		["a fractional limit", { sort: "cpu", limit: 2.5 }],
		["another sort", { sort: "pid", limit: 5 }],
		["a signal", { sort: "cpu", limit: 5, signal: 9 }],
		["a pid", { sort: "cpu", limit: 5, pid: 1 }],
		["a path", { sort: "cpu", limit: 5, path: "/etc" }],
		[
			"a string for the sort that names a command",
			{ sort: "cpu; id", limit: 5 },
		],
	])("refuses %s", async (_name, args) => {
		await expect(runOp(procOps(), "proc.top", args)).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("the helper's own /proc is never replaced by anything a request says", () => {
		// The module is built once from deps: no argument of the operation reaches a path.
		expect(Object.keys(HELPER_OPS["proc.top"].args.shape).sort()).toEqual([
			"limit",
			"sort",
		]);
	});
});
