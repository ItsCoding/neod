import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_OPS, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	APT_UNIT_FILES,
	createAptModule,
	parseShow,
	tailText,
	viewOf,
} from "./apt.js";
import type { ChildCall, RunChild } from "./limits.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";

/** A pretend systemd: five units, `restart` starts a run, `finish` ends it. Every call is kept for the asserts. */
function fakeSystemd() {
	const calls: string[][] = [];
	const state = new Map<
		string,
		{
			active: string;
			sub: string;
			result: string;
			status: number;
			inv: string;
			started: number;
			changed: number;
		}
	>();
	let counter = 0;
	let clock = 1_700_000_000;
	for (const file of Object.values(APT_UNIT_FILES))
		state.set(file, {
			active: "inactive",
			sub: "dead",
			result: "success",
			status: 0,
			inv: "",
			started: 0,
			changed: 0,
		});
	const hex = (n: number) => n.toString(16).padStart(32, "0");
	let failRestart = false;
	let failShow = false;
	let updateActive = false;
	let failUpdateShow = false;
	const run: RunChild = async (call: ChildCall) => {
		calls.push(call.args);
		expect(call.file).toBe("/usr/bin/systemctl");
		const args = call.args.filter(
			(a) => !a.startsWith("--no-pager") && a !== "--no-ask-password",
		);
		if (args[0] === "show") {
			const names = args.slice(args.indexOf("--") + 1);
			if (names.length === 1 && names[0] === "neo-update.service") {
				// the transient unit of neo's own update: gone when it is not running (systemd still answers, not-found)
				if (failUpdateShow) return { code: 1, stdout: "" };
				return {
					code: 0,
					stdout: updateActive
						? "Id=neo-update.service\nLoadState=loaded\nActiveState=active\nSubState=running\n"
						: "Id=neo-update.service\nLoadState=not-found\nActiveState=inactive\nSubState=dead\n",
				};
			}
			if (failShow) return { code: 1, stdout: "" };
			return {
				code: 0,
				stdout: names
					.map((n) => {
						const s = state.get(n);
						if (!s) return `Id=${n}\nLoadState=not-found\n`;
						return [
							`Id=${n}`,
							"LoadState=loaded",
							`ActiveState=${s.active}`,
							`SubState=${s.sub}`,
							`Result=${s.result}`,
							`ExecMainStatus=${s.status}`,
							`InvocationID=${s.inv}`,
							`InactiveExitTimestamp=${s.started ? `@${s.started}` : "@0"}`,
							`StateChangeTimestamp=${s.changed ? `@${s.changed}` : "@0"}`,
						].join("\n");
					})
					.join("\n\n"),
			};
		}
		if (args[0] === "restart") {
			if (failRestart) return { code: 1, stdout: "" };
			expect(args.slice(0, 3)).toEqual(["restart", "--no-block", "--"]);
			const file = args[3] as string;
			const s = state.get(file);
			if (!s) return { code: 5, stdout: "" };
			counter += 1;
			s.active = "activating";
			s.sub = "start";
			s.inv = hex(counter);
			s.started = clock;
			return { code: 0, stdout: "" };
		}
		if (args[0] === "--no-block" && args[1] === "reboot")
			return { code: 0, stdout: "" };
		throw new Error(`unexpected systemctl call: ${args.join(" ")}`);
	};
	return {
		run,
		calls,
		finish(file: string, ok: boolean, status = ok ? 0 : 100) {
			const s = state.get(file);
			if (!s) throw new Error("no unit");
			clock += 30;
			s.changed = clock;
			s.active = ok ? "active" : "failed";
			s.sub = ok ? "exited" : "failed";
			s.result = ok ? "success" : "exit-code";
			s.status = status;
		},
		failRestart: (v: boolean) => {
			failRestart = v;
		},
		failShow: (v: boolean) => {
			failShow = v;
		},
		updateActive: (v: boolean) => {
			updateActive = v;
		},
		failUpdateShow: (v: boolean) => {
			failUpdateShow = v;
		},
		restarts: () => calls.filter((c) => c.includes("restart")),
	};
}

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-apt-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function module(
	systemd = fakeSystemd(),
	over: Parameters<typeof createAptModule>[0] = {},
) {
	let now = 1_000_000;
	const mod = createAptModule({
		run: systemd.run,
		logDir: dir,
		startMinGapMs: 0,
		rebootMinGapMs: 60_000,
		now: () => now,
		sleep: async (ms) => {
			now += ms;
		},
		settleMs: 1000,
		...over,
	});
	return { ...mod, systemd, advance: (ms: number) => (now += ms) };
}

describe("apt units: what the helper starts", () => {
	test("each op starts exactly its fixed unit with `restart --no-block --` and nothing else", async () => {
		const cases: [() => Promise<unknown>, string][] = [];
		const m = module();
		cases.push([() => m.ops["apt.check"]({}), "neo-apt-check.service"]);
		for (const [run, unit] of cases) {
			await run();
			expect(m.systemd.restarts().at(-1)).toEqual([
				"--no-pager",
				"--no-ask-password",
				"restart",
				"--no-block",
				"--",
				unit,
			]);
			m.systemd.finish(unit, true);
		}
		await m.ops["apt.upgrade"]({ mode: "apply" });
		expect(m.systemd.restarts().at(-1)?.at(-1)).toBe("neo-apt-upgrade.service");
		m.systemd.finish("neo-apt-upgrade.service", true);
		await m.ops["apt.upgrade"]({ mode: "simulate" });
		expect(m.systemd.restarts().at(-1)?.at(-1)).toBe(
			"neo-apt-simulate.service",
		);
		m.systemd.finish("neo-apt-simulate.service", true);
		await m.ops["apt.security.set"]({ enabled: true });
		expect(m.systemd.restarts().at(-1)?.at(-1)).toBe(
			"neo-apt-security-on.service",
		);
		m.systemd.finish("neo-apt-security-on.service", true);
		await m.ops["apt.security.set"]({ enabled: false });
		expect(m.systemd.restarts().at(-1)?.at(-1)).toBe(
			"neo-apt-security-off.service",
		);
	});

	test("the answer carries the invocation of the run that was started", async () => {
		const m = module();
		const out = await m.ops["apt.check"]({});
		expect(out).toEqual({ ok: true, invocation: "1".padStart(32, "0") });
	});

	test("while any of the five runs, every start and the reboot are refused (CONFLICT) and nothing is restarted", async () => {
		const m = module();
		await m.ops["apt.check"]({});
		const before = m.systemd.restarts().length;
		for (const call of [
			() => m.ops["apt.check"]({}),
			() => m.ops["apt.upgrade"]({ mode: "apply" }),
			() => m.ops["apt.upgrade"]({ mode: "simulate" }),
			() => m.ops["apt.security.set"]({ enabled: true }),
			() => m.ops["system.reboot"]({}),
		])
			await expect(call()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(m.systemd.restarts().length).toBe(before);
		expect(m.systemd.calls.some((c) => c.includes("reboot"))).toBe(false);
	});

	test("while neod's own update (neo-update.service) runs, every start and the reboot are refused; when it is over they work again", async () => {
		const m = module();
		m.systemd.updateActive(true);
		for (const call of [
			() => m.ops["apt.check"]({}),
			() => m.ops["apt.upgrade"]({ mode: "apply" }),
			() => m.ops["apt.upgrade"]({ mode: "simulate" }),
			() => m.ops["apt.security.set"]({ enabled: true }),
			() => m.ops["apt.security.set"]({ enabled: false }),
			() => m.ops["system.reboot"]({}),
		])
			await expect(call()).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringMatching(/neod is being updated/),
			});
		expect(m.systemd.restarts()).toEqual([]);
		expect(m.systemd.calls.some((c) => c.includes("reboot"))).toBe(false);
		// the status stays readable while it runs
		await expect(m.ops["apt.status"]({})).resolves.toBeTruthy();
		m.systemd.updateActive(false);
		await expect(m.ops["apt.check"]({})).resolves.toMatchObject({ ok: true });
	});

	test("when systemd cannot say whether neod's own update runs, every start and the reboot are refused (fail closed)", async () => {
		const m = module();
		m.systemd.failUpdateShow(true);
		for (const call of [
			() => m.ops["apt.check"]({}),
			() => m.ops["apt.upgrade"]({ mode: "apply" }),
			() => m.ops["apt.security.set"]({ enabled: false }),
			() => m.ops["system.reboot"]({}),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(m.systemd.restarts()).toEqual([]);
		expect(m.systemd.calls.some((c) => c.includes("reboot"))).toBe(false);
		m.systemd.failUpdateShow(false);
		await expect(m.ops["apt.check"]({})).resolves.toMatchObject({ ok: true });
	});

	test("two starts at the same moment: one wins, the other is refused", async () => {
		const m = module();
		const results = await Promise.allSettled([
			m.ops["apt.check"]({}),
			m.ops["apt.upgrade"]({ mode: "apply" }),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const refused = results.find((r) => r.status === "rejected");
		expect((refused as PromiseRejectedResult).reason).toMatchObject({
			code: "CONFLICT",
		});
		expect(m.systemd.restarts()).toHaveLength(1);
	});

	test("a second run after the first ended works (the unit stays active until restarted)", async () => {
		const m = module();
		await m.ops["apt.check"]({});
		m.systemd.finish("neo-apt-check.service", true);
		const second = await m.ops["apt.check"]({});
		expect(second.invocation).toBe("2".padStart(32, "0"));
	});

	test("starts closer together than the gap are refused", async () => {
		const m = module(fakeSystemd(), { startMinGapMs: 5000 });
		await m.ops["apt.check"]({});
		m.systemd.finish("neo-apt-check.service", true);
		await expect(m.ops["apt.check"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		m.advance(6000);
		await expect(m.ops["apt.check"]({})).resolves.toMatchObject({ ok: true });
	});

	test("a unit that cannot be started (not installed) is UNAVAILABLE with a pointer to the installer", async () => {
		const m = module();
		m.systemd.failRestart(true);
		await expect(m.ops["apt.check"]({})).rejects.toThrow(/installer/);
	});

	test("systemd not answering is UNAVAILABLE and nothing is started", async () => {
		const m = module();
		m.systemd.failShow(true);
		await expect(m.ops["apt.check"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(m.systemd.restarts()).toHaveLength(0);
	});
});

describe("apt.status", () => {
	test("never run: all idle; running; succeeded; failed with its exit status and times", async () => {
		const m = module();
		let { units } = await m.ops["apt.status"]({});
		expect(Object.values(units).every((u) => u.state === "idle")).toBe(true);
		await m.ops["apt.upgrade"]({ mode: "apply" });
		units = (await m.ops["apt.status"]({})).units;
		expect(units.upgrade).toMatchObject({
			state: "running",
			endedAt: null,
			exitStatus: null,
			startedAt: 1_700_000_000_000,
		});
		m.systemd.finish("neo-apt-upgrade.service", false, 100);
		units = (await m.ops["apt.status"]({})).units;
		expect(units.upgrade).toMatchObject({
			state: "failed",
			exitStatus: 100,
			endedAt: 1_700_000_030_000,
		});
		m.systemd.finish("neo-apt-upgrade.service", true);
		units = (await m.ops["apt.status"]({})).units;
		expect(units.upgrade.state).toBe("succeeded");
	});

	test("viewOf: a unit that is not loaded, or garbage, is idle and never an invented success", () => {
		for (const block of <Record<string, string>[]>[
			{},
			{ LoadState: "not-found", ActiveState: "active", Result: "success" },
			{ LoadState: "loaded", ActiveState: "weird" },
			{
				LoadState: "loaded",
				ActiveState: "active",
				SubState: "exited",
				Result: "timeout",
			},
		]) {
			const view = viewOf(block);
			expect(view.state === "succeeded").toBe(false);
		}
		expect(viewOf({ LoadState: "not-found" }).state).toBe("idle");
		expect(
			viewOf({
				LoadState: "loaded",
				ActiveState: "active",
				SubState: "exited",
				Result: "timeout",
			}).state,
		).toBe("failed");
	});

	test("viewOf: a bad invocation id or status text is dropped, not passed on", () => {
		const view = viewOf({
			LoadState: "loaded",
			ActiveState: "failed",
			Result: "exit-code",
			InvocationID: "not hex; rm -rf /",
			ExecMainStatus: "1; x",
			StateChangeTimestamp: "@99999999999999999999",
		});
		expect(view.invocation).toBeNull();
		expect(view.exitStatus).toBeNull();
		expect(view.endedAt).toBeNull();
	});

	test("parseShow reads blocks in any order by their Id", () => {
		const out = parseShow("Id=a.service\nX=1\n\nId=b.service\nX=2\n");
		expect(out["a.service"]?.X).toBe("1");
		expect(out["b.service"]?.X).toBe("2");
	});
});

describe("apt.log", () => {
	test("a missing log is an empty answer, not an error", async () => {
		const m = module();
		expect(await m.ops["apt.log"]({ unit: "check" })).toEqual({
			text: "",
			truncated: false,
		});
	});

	test("the end of a long log, cut at a line start, control characters and secrets taken out", async () => {
		const m = module();
		const line = "Get:1 http://deb.debian.org/debian trixie InRelease\n";
		const big = line.repeat(10_000);
		writeFileSync(
			join(dir, "neo-apt-check.log"),
			`${big}\u001b[31mred\u001b[0m\u0000 token=abcdef123456 https://user:pw@host/x\n`,
		);
		const out = await m.ops["apt.log"]({ unit: "check" });
		expect(out.truncated).toBe(true);
		expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(256 * 1024);
		expect(out.text.startsWith("Get:1")).toBe(true);
		expect(out.text).not.toContain("\u001b");
		expect(out.text).not.toContain("\u0000");
		expect(out.text).not.toContain("abcdef123456");
		expect(out.text).not.toContain("user:pw@");
		expect(out.text.endsWith("\n")).toBe(true);
	});

	test("a log that is a symlink is not followed", async () => {
		const m = module();
		writeFileSync(join(dir, "secret"), "do not show");
		symlinkSync(join(dir, "secret"), join(dir, "neo-apt-upgrade.log"));
		await expect(m.ops["apt.log"]({ unit: "upgrade" })).rejects.toBeInstanceOf(
			NeoError,
		);
	});

	test("a log that is a folder gives nothing", async () => {
		const m = module();
		mkdirSync(join(dir, "neo-apt-simulate.log"));
		expect(await m.ops["apt.log"]({ unit: "simulate" })).toEqual({
			text: "",
			truncated: false,
		});
	});

	test("tailText keeps a short, uncut log whole", () => {
		expect(tailText(Buffer.from("a\nb\n"), false)).toBe("a\nb\n");
		expect(tailText(Buffer.from("partial\nb\n"), true)).toBe("b\n");
	});
});

describe("system.reboot", () => {
	test("asks systemd once, with --no-block, and not again within a minute", async () => {
		const m = module();
		await expect(m.ops["system.reboot"]({})).resolves.toEqual({ ok: true });
		expect(m.systemd.calls.at(-1)).toEqual([
			"--no-pager",
			"--no-ask-password",
			"--no-block",
			"reboot",
		]);
		await expect(m.ops["system.reboot"]({})).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		m.advance(61_000);
		await expect(m.ops["system.reboot"]({})).resolves.toEqual({ ok: true });
	});
});

describe("the operations through the allow-list", () => {
	test("none of the new operations takes more than its enum or boolean: extra and hostile fields are INVALID", async () => {
		const handlers = createOps({
			...defaultOpsDeps(() => "test"),
			apt: { run: fakeSystemd().run, logDir: dir, startMinGapMs: 0 },
		});
		for (const [op, args] of [
			["apt.check", { command: "rm -rf /" }],
			["apt.upgrade", { mode: "apply", extra: "--force-yes" }],
			["apt.upgrade", { mode: "dist-upgrade" }],
			["apt.security.set", { enabled: "yes" }],
			["apt.log", { unit: "../../etc/shadow" }],
			["apt.log", { unit: "check", path: "/etc/shadow" }],
			["system.reboot", { now: true }],
		] as const)
			await expect(runOp(handlers, op, args)).rejects.toMatchObject({
				code: "INVALID",
			});
	});

	test("the operations are in the allow-list with a timer", () => {
		for (const op of [
			"apt.check",
			"apt.upgrade",
			"apt.security.set",
			"apt.status",
			"apt.log",
			"system.reboot",
		] as const)
			expect(HELPER_OPS[op].timeoutMs).toBeGreaterThan(0);
	});

	test("the module writes no unit files", () => {
		expect(createAptModule({}).unitNames).toEqual([]);
	});
});
