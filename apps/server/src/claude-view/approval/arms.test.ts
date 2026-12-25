import type { RunScriptOptions } from "@neo/host";
import { describe, expect, it, vi } from "vitest";
import { PROBE_SCRIPT } from "../probe.js";
import { ARM_SCRIPT } from "./arm-script.js";
import { ApprovalArms, type ApproveLinkPort, ARM_LIMITS } from "./arms.js";
import { FakeTime } from "./fake-time.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";
const T1 = "abcdefghij";
const T2 = "klmnopqrst";

const probeOut = (id: string | null, cwd = "/work/demo") =>
	id === null
		? "pane 100\nps 100 1\nend\n"
		: [
				"pane 100",
				`reg ${JSON.stringify({ pid: 102, sessionId: id, cwd, startedAt: 1, status: "idle", version: "2.1.349" })}`,
				"ps 100 1",
				"ps 102 100",
				"end",
				"",
			].join("\n");

function setup() {
	const time = new FakeTime();
	/** What each terminal session's pane runs. */
	const panes: Record<string, { id: string | null; cwd?: string }> = {
		[T1]: { id: A },
		[T2]: { id: C, cwd: "/work/other" },
	};
	const armCalls: { target?: string; args: string[] }[] = [];
	const probes: string[] = [];
	let armCode = 0;
	let probeFails = false;
	const run = vi.fn(async (o: RunScriptOptions) => {
		if (o.script === PROBE_SCRIPT) {
			if (probeFails) throw new Error("ssh: no route");
			const id = o.args?.[0] as string;
			probes.push(id);
			const pane = panes[id];
			return {
				code: 0,
				stdout: probeOut(pane?.id ?? null, pane?.cwd),
				stderr: "",
			};
		}
		if (o.script === ARM_SCRIPT) {
			armCalls.push({
				...(o.target !== undefined ? { target: o.target } : {}),
				args: o.args ?? [],
			});
			return { code: armCode, stdout: "", stderr: "" };
		}
		throw new Error("unexpected script");
	});
	const acquired: string[] = [];
	const released: string[] = [];
	let transport: "socket" | "spool" | "off" = "socket";
	const link: ApproveLinkPort = {
		acquire: (target) => {
			acquired.push(target);
			return () => {
				released.push(target);
			};
		},
		transport: () => transport,
	};
	const ended = new Set<string>();
	const audits: {
		action: string;
		terminalId: string;
		detail: Record<string, unknown>;
	}[] = [];
	const changes: string[] = [];
	const disarmed: { terminalId: string; reason: string }[] = [];
	const moved: { terminalId: string; from: string | null }[] = [];
	const make = () =>
		new ApprovalArms({
			run,
			driverTarget: (target) => (target === "host" ? undefined : target),
			link,
			clock: time.clock,
			timers: time.timers,
			terminalEnded: (id) => ended.has(id),
			onChange: (id) => changes.push(id),
			onAudit: (action, terminalId, detail) =>
				audits.push({ action, terminalId, detail }),
			onDisarm: (terminalId, reason) => disarmed.push({ terminalId, reason }),
			onMove: (terminalId, from) => moved.push({ terminalId, from }),
		});
	return {
		time,
		panes,
		armCalls,
		probes,
		acquired,
		released,
		ended,
		audits,
		changes,
		disarmed,
		moved,
		arms: make(),
		make,
		setArmCode: (code: number) => {
			armCode = code;
		},
		failProbes: (on: boolean) => {
			probeFails = on;
		},
		setTransport: (t: "socket" | "spool" | "off") => {
			transport = t;
		},
	};
}
const arm = async (
	s: ReturnType<typeof setup>,
	target: string,
	terminal: string,
	scope: "all" | "read-only" = "all",
) => s.arms.commit(await s.arms.prepare(target, terminal), scope);

describe("ApprovalArms", () => {
	it("arming probes first and refuses a session without Claude", async () => {
		const s = setup();
		s.panes[T1] = { id: null };
		await expect(s.arms.prepare("host", T1)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Claude Code is not running in this session.",
		});
		expect(s.armCalls).toEqual([]);
		expect(s.acquired).toEqual([]);
		const plan = await (async () => {
			s.panes[T1] = { id: A };
			return s.arms.prepare("host", T1);
		})();
		expect(plan).toEqual({
			target: "host",
			terminalId: T1,
			claudeSession: A,
			root: "/work/demo",
		});
		// nothing is armed by a probe alone
		expect(s.arms.get(T1)).toBeUndefined();
		expect(s.armCalls).toEqual([]);
	});

	it("an unreachable machine is unavailable, not a conflict", async () => {
		const s = setup();
		s.failProbes(true);
		await expect(s.arms.prepare("vm1", T1)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	it("names a saved server as one in its refusals", async () => {
		const s = setup();
		const server = "srv-0123abcd";
		s.failProbes(true);
		await expect(s.arms.prepare(server, T1)).rejects.toThrow(
			"The server is not reachable.",
		);
		s.failProbes(false);
		s.setArmCode(1);
		await expect(arm(s, server, T1)).rejects.toThrow(
			"neod could not reach the server to switch this on.",
		);
		await expect(arm(s, "vm1", T1)).rejects.toThrow(
			"neod could not reach the machine to switch this on.",
		);
	});

	it("commit syncs the armed ids, holds the link and records the project root", async () => {
		const s = setup();
		const record = await arm(s, "host", T1);
		expect(s.acquired).toEqual(["host"]);
		expect(s.armCalls).toEqual([{ args: ["sync", A] }]);
		expect(record).toMatchObject({
			terminalId: T1,
			target: "host",
			claudeSession: A,
			root: "/work/demo",
			scope: "all",
		});
		expect(record.expiresAt - record.armedAt).toBe(ARM_LIMITS.lifetimeMs);
		expect(record.knownHosts.size).toBe(0);
		await arm(s, "host", T2, "read-only");
		expect(s.armCalls.at(-1)).toEqual({ args: ["sync", A, C] });
		expect(s.acquired).toEqual(["host"]);
		expect(s.arms.recordFor("host", C)?.root).toBe("/work/other");
		expect(s.arms.recordFor("host", C)?.scope).toBe("read-only");
		// another machine is its own link and its own sync
		const s2 = setup();
		await arm(s2, "vm1", T1);
		expect(s2.armCalls).toEqual([{ target: "vm1", args: ["sync", A] }]);
		expect(s.arms.recordFor("vm1", A)).toBeUndefined();
		expect(s.arms.recordFor("host", B)).toBeUndefined();
	});

	it("arming the same session again replaces its record and keeps one hold of the link", async () => {
		const s = setup();
		await arm(s, "host", T1, "read-only");
		const again = await arm(s, "host", T1, "all");
		expect(again.scope).toBe("all");
		expect(s.acquired).toEqual(["host"]);
		expect(s.armCalls.at(-1)).toEqual({ args: ["sync", A] });
	});

	it("a sync that fails leaves nothing armed and the link released", async () => {
		const s = setup();
		s.setArmCode(3);
		await expect(arm(s, "host", T1)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(s.arms.get(T1)).toBeUndefined();
		expect(s.released).toEqual(["host"]);
		expect(s.time.pending).toBe(0);
	});

	it("follows /clear: a new Claude session id moves the arm", async () => {
		const s = setup();
		await arm(s, "host", T1);
		s.arms.get(T1)?.knownHosts.add("example.org");
		s.panes[T1] = { id: B, cwd: "/work/moved" };
		await s.time.run(ARM_LIMITS.probeMs);
		expect(s.armCalls.at(-1)).toEqual({ args: ["sync", B] });
		expect(s.arms.recordFor("host", B)).toMatchObject({
			claudeSession: B,
			root: "/work/moved",
		});
		expect(s.arms.recordFor("host", A)).toBeUndefined();
		// what the owner allowed for the old Claude session does not carry over
		expect(s.arms.recordFor("host", B)?.knownHosts.size).toBe(0);
		expect(s.audits.at(-1)).toMatchObject({
			action: "claude.approvals.moved",
			terminalId: T1,
			detail: { machine: "host", claudeSession: B },
		});
		expect(s.moved).toEqual([{ terminalId: T1, from: A }]);
		expect(s.changes).toContain(T1);
	});

	it("keeps the arm when Claude is gone and takes the next one that starts", async () => {
		const s = setup();
		await arm(s, "host", T1);
		s.panes[T1] = { id: null };
		await s.time.run(ARM_LIMITS.probeMs);
		expect(s.arms.get(T1)).toMatchObject({ claudeSession: null });
		expect(s.armCalls.at(-1)).toEqual({ args: ["sync"] });
		expect(s.arms.recordFor("host", A)).toBeUndefined();
		s.panes[T1] = { id: B };
		await s.time.run(ARM_LIMITS.probeMs);
		expect(s.arms.recordFor("host", B)).toBeDefined();
		expect(s.armCalls.at(-1)).toEqual({ args: ["sync", B] });
		// a probe that fails changes nothing
		s.failProbes(true);
		const calls = s.armCalls.length;
		await s.time.run(ARM_LIMITS.probeMs);
		expect(s.armCalls).toHaveLength(calls);
		expect(s.arms.recordFor("host", B)).toBeDefined();
	});

	it("ends after 24 hours and when the terminal session ends", async () => {
		const s = setup();
		await arm(s, "host", T1);
		await arm(s, "host", T2);
		// still armed a moment before, and the lookup itself refuses an expired record before any tick ran
		s.time.now += ARM_LIMITS.lifetimeMs - 1;
		expect(s.arms.recordFor("host", A)).toBeDefined();
		s.time.now += 2;
		expect(s.arms.recordFor("host", A)).toBeUndefined();
		expect(s.arms.get(T1)).toBeUndefined();
		await s.time.run(ARM_LIMITS.probeMs);
		expect(s.disarmed).toEqual(
			expect.arrayContaining([
				{ terminalId: T1, reason: "expired" },
				{ terminalId: T2, reason: "expired" },
			]),
		);
		expect(s.released).toEqual(["host"]);
		expect(s.armCalls.at(-1)).toEqual({ args: ["sync"] });
		expect(s.time.pending).toBe(0);

		const e = setup();
		await arm(e, "host", T1);
		await arm(e, "host", T2);
		e.ended.add(T1);
		await e.time.run(ARM_LIMITS.probeMs);
		expect(e.disarmed).toEqual([{ terminalId: T1, reason: "ended" }]);
		expect(e.armCalls.at(-1)).toEqual({ args: ["disarm", A] });
		expect(e.released).toEqual([]);
		expect(e.arms.get(T2)).toBeDefined();
		e.ended.add(T2);
		await e.time.run(ARM_LIMITS.probeMs);
		expect(e.released).toEqual(["host"]);
		expect(e.audits.map((a) => a.action)).toEqual([
			"claude.approvals.ended",
			"claude.approvals.ended",
		]);
	});

	it("an owner's disarm removes the file and releases the link after the last arm", async () => {
		const s = setup();
		await arm(s, "host", T1);
		await arm(s, "host", T2);
		await s.arms.disarm(T1, "owner");
		expect(s.armCalls.at(-1)).toEqual({ args: ["disarm", A] });
		expect(s.released).toEqual([]);
		expect(s.arms.recordFor("host", A)).toBeUndefined();
		await s.arms.disarm(T2, "owner");
		expect(s.armCalls.at(-1)).toEqual({ args: ["sync"] });
		expect(s.released).toEqual(["host"]);
		expect(s.disarmed).toEqual([
			{ terminalId: T1, reason: "owner" },
			{ terminalId: T2, reason: "owner" },
		]);
		// nothing to disarm is not an error
		await s.arms.disarm(T1, "owner");
		expect(s.released).toEqual(["host"]);
		// a script that fails does not stop the disarm: neo's record decides
		const f = setup();
		await arm(f, "host", T1);
		f.setArmCode(3);
		await f.arms.disarm(T1, "owner");
		expect(f.arms.get(T1)).toBeUndefined();
		expect(f.released).toEqual(["host"]);
	});

	it("after a restart nothing is armed and the first arm clears stale files", async () => {
		const s = setup();
		await arm(s, "host", T1);
		await s.arms.stop();
		expect(s.released).toEqual(["host"]);
		const fresh = s.make();
		expect(fresh.recordFor("host", A)).toBeUndefined();
		expect(fresh.get(T1)).toBeUndefined();
		s.armCalls.length = 0;
		await fresh.commit(await fresh.prepare("host", T2), "all");
		expect(s.armCalls).toEqual([{ args: ["sync", C] }]);
		for (const call of s.armCalls) expect(call.args[0]).not.toBe("arm");
	});

	it("says whether the machine's link carries", async () => {
		const s = setup();
		expect(s.arms.socket("host")).toBe("ready");
		s.setTransport("spool");
		expect(s.arms.socket("host")).toBe("down");
		s.setTransport("off");
		expect(s.arms.socket("host")).toBe("down");
	});

	it("tells the view when the machine's link starts or stops carrying", async () => {
		const s = setup();
		await arm(s, "host", T1);
		await s.time.run(ARM_LIMITS.probeMs);
		const before = s.changes.filter((c) => c === T1).length;
		await s.time.run(ARM_LIMITS.probeMs);
		expect(s.changes.filter((c) => c === T1)).toHaveLength(before);
		s.setTransport("spool");
		await s.time.run(ARM_LIMITS.probeMs);
		expect(s.changes.filter((c) => c === T1)).toHaveLength(before + 1);
		s.setTransport("socket");
		await s.time.run(ARM_LIMITS.probeMs);
		expect(s.changes.filter((c) => c === T1)).toHaveLength(before + 2);
	});

	it("never probes with two ticks at once, and the timer stops with the last arm", async () => {
		const s = setup();
		await arm(s, "host", T1);
		expect(s.time.pending).toBe(1);
		const before = s.probes.length;
		await Promise.all([s.arms.tick(), s.arms.tick()]);
		expect(s.probes).toHaveLength(before + 1);
		await s.arms.disarm(T1, "owner");
		expect(s.time.pending).toBe(0);
	});
});
