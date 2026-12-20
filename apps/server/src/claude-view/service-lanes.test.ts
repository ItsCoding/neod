import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type {
	ClaudeReadOptions,
	RunScriptOptions,
	TerminalDriver,
} from "@neo/host";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CREW_SCRIPT } from "./crew.js";
import type { EventHub } from "./events.js";
import {
	PLAIN_AGENT,
	TEAM_PROJECT,
	TEAM_SESSION,
	teamHome,
} from "./fixtures/team.js";
import type { SpoolEvent } from "./plugin/spool.js";
import { PROBE_SCRIPT } from "./probe.js";
import {
	ClaudeViewService,
	type ServiceLimits,
	type Timers,
} from "./service.js";

// The service with a crew: the crew script really runs over the fixture home, timers are manual.

const TERMINAL = "abcdefghij";
let home: string;
beforeAll(async () => {
	home = await teamHome();
});

function fakeTimers() {
	let now = 0;
	let nextId = 1;
	const pending = new Map<number, { at: number; fn: () => void }>();
	const settle = async () => {
		for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
	};
	const timers: Timers = {
		setTimeout(fn, ms) {
			const id = nextId++;
			pending.set(id, { at: now + ms, fn });
			return id;
		},
		clearTimeout(handle) {
			pending.delete(handle as number);
		},
	};
	return {
		timers,
		async run(ms: number) {
			const target = now + ms;
			for (;;) {
				const due = [...pending.entries()]
					.filter(([, t]) => t.at <= target)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				pending.delete(due[0]);
				now = due[1].at;
				due[1].fn();
				await settle();
			}
			now = target;
			await settle();
		},
	};
}

const probeOut = [
	"pane 100 %0 7",
	`reg ${JSON.stringify({ pid: 102, sessionId: TEAM_SESSION, cwd: "/work/team", startedAt: 1, status: "idle", version: "2.1.353" })}`,
	"ps 100 1",
	"ps 102 100",
	"end",
	"",
].join("\n");

function setup(limits: Partial<ServiceLimits> = {}) {
	const state = { crewFailures: 0, crewCalls: 0 };
	const runScript = vi.fn(async (o: RunScriptOptions) => {
		if (o.script === PROBE_SCRIPT)
			return { code: 0, stdout: probeOut, stderr: "" };
		if (o.script !== CREW_SCRIPT) throw new Error("unexpected script");
		state.crewCalls += 1;
		if (state.crewFailures > 0) {
			state.crewFailures -= 1;
			throw new Error("ssh: reset");
		}
		const r = spawnSync(
			"/bin/sh",
			["-c", o.script, "neo-script", ...(o.args ?? [])],
			{
				env: { PATH: process.env.PATH, HOME: home },
				encoding: "utf8",
			},
		);
		return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
	});
	const readClaudeTranscript = vi.fn(async (o: ClaudeReadOptions) => {
		const file = join(home, o.path);
		let size: number;
		try {
			size = statSync(file).size;
		} catch {
			return null;
		}
		const start = o.fromEnd ? Math.max(0, size - o.maxBytes) : o.from;
		return {
			ino: "1",
			size,
			start,
			bytes: readFileSync(file).subarray(start, start + o.maxBytes),
		};
	});
	const driver = { runScript, readClaudeTranscript } as unknown as Pick<
		TerminalDriver,
		"runScript" | "readClaudeTranscript"
	>;
	let emit: (event: SpoolEvent) => void = () => {};
	const events = {
		acquire: () => () => {},
		subscribe: (_target: string, listener: (event: SpoolEvent) => void) => {
			emit = listener;
			return () => {};
		},
		hookState: () => undefined,
	} as unknown as EventHub;
	const time = fakeTimers();
	const service = new ClaudeViewService({
		driver: () => driver,
		timers: time.timers,
		limits,
		events,
		now: () => 1_800_000_000_000,
	});
	return {
		service,
		time,
		state,
		readClaudeTranscript,
		emit: (e: SpoolEvent) => emit(e),
	};
}

const subagentFile = `.claude/projects/${TEAM_PROJECT}/${TEAM_SESSION}/subagents/agent-${PLAIN_AGENT}.jsonl`;

describe("ClaudeViewService crew and lanes", () => {
	it("runs the scan loop only while the watch is open and backs off on failure", async () => {
		const t = setup();
		const view = await t.service.open("host", TERMINAL);
		await t.time.run(2_999);
		expect(t.state.crewCalls).toBe(0);
		t.state.crewFailures = 3;
		await t.time.run(1);
		expect(t.state.crewCalls).toBe(1);
		await t.time.run(5_999);
		expect(t.state.crewCalls).toBe(1);
		await t.time.run(1);
		expect(t.state.crewCalls).toBe(2);
		await t.time.run(9_999);
		expect(t.state.crewCalls).toBe(2);
		await t.time.run(1);
		expect(t.state.crewCalls).toBe(3);
		await t.time.run(10_000);
		expect(t.state.crewCalls).toBe(4);
		await t.time.run(3_000);
		expect(t.state.crewCalls).toBe(5);
		view.close();
		await t.time.run(20_000);
		expect(t.state.crewCalls).toBe(5);
		t.service.stop();
	});

	it("sends the crew to the viewers when the scan found it", async () => {
		const t = setup();
		const view = await t.service.open("host", TERMINAL);
		expect(view.drain()[0]).toMatchObject({ type: "snapshot" });
		await t.time.run(3_000);
		const crew = view.drain().filter((m) => m.type === "crew");
		expect(crew).toHaveLength(1);
		expect(crew[0]).toMatchObject({
			crew: { team: { members: [{ name: "scout" }, { name: "critic" }] } },
		});
		await t.time.run(3_000);
		expect(view.drain().filter((m) => m.type === "crew")).toHaveLength(0);
		t.service.stop();
	});

	it("a lane handle gets the lane snapshot first, then patches, and closes with the watch", async () => {
		const t = setup();
		const view = await t.service.open("host", TERMINAL);
		await t.time.run(3_000);
		const lane = await t.service.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			PLAIN_AGENT,
		);
		const first = lane.drain();
		expect(first[0]).toMatchObject({
			type: "lane-snapshot",
			agentId: PLAIN_AGENT,
		});
		appendFileSync(
			join(home, subagentFile),
			`${JSON.stringify({ type: "assistant", uuid: "sv1", isSidechain: true, agentId: PLAIN_AGENT, sessionId: TEAM_SESSION, timestamp: "2026-01-02T11:00:00.000Z", message: { role: "assistant", id: "m-sv1", content: [{ type: "text", text: "late" }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n`,
		);
		await t.time.run(750);
		expect(lane.drain().some((m) => m.type === "lane-patches")).toBe(true);
		view.close();
		expect(lane.drain()).toEqual([
			{
				type: "lane-closed",
				sessionId: TEAM_SESSION,
				agentId: PLAIN_AGENT,
				reason: "watch-closed",
			},
		]);
		t.service.stop();
	});

	it("refuses a lane without an open watch and one viewer too many; the last viewer closes the lane at once", async () => {
		const t = setup({ maxLaneViewers: 2 });
		await expect(
			t.service.openLane("host", TERMINAL, TEAM_SESSION, PLAIN_AGENT),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Open the chat view first",
		});
		const view = await t.service.open("host", TERMINAL);
		await t.time.run(3_000);
		const one = await t.service.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			PLAIN_AGENT,
		);
		const two = await t.service.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			PLAIN_AGENT,
		);
		await expect(
			t.service.openLane("host", TERMINAL, TEAM_SESSION, PLAIN_AGENT),
		).rejects.toMatchObject({ code: "CONFLICT" });
		one.close();
		expect(two.drain().some((m) => m.type === "lane-closed")).toBe(false);
		two.close();
		// a lane that nobody looks at is closed: opening it again reads its file again
		const laneReads = () =>
			t.readClaudeTranscript.mock.calls.filter(([o]) =>
				o.path.includes("subagents"),
			).length;
		const before = laneReads();
		const again = await t.service.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			PLAIN_AGENT,
		);
		expect(again.drain()[0]).toMatchObject({ type: "lane-snapshot" });
		expect(laneReads()).toBeGreaterThan(before);
		view.close();
		t.service.stop();
	});

	it("routes a hook event to the follower of its session: a crew message reaches the viewer", async () => {
		const t = setup();
		const view = await t.service.open("host", TERMINAL);
		await t.time.run(3_000);
		view.drain();
		t.emit({
			event: "TeammateIdle",
			at: 1_800_000_000,
			session: TEAM_SESSION,
			teammate: "critic",
		} as SpoolEvent);
		await t.time.run(0);
		const crew = view.drain().filter((m) => m.type === "crew");
		expect(crew).toHaveLength(1);
		expect(JSON.stringify(crew[0])).toContain("mate-idle:critic");
		t.service.stop();
	});

	it("counts a lane that is being opened against the limit: two opens at once cannot both pass the last place", async () => {
		const t = setup({ maxLaneViewers: 2 });
		const view = await t.service.open("host", TERMINAL);
		await t.time.run(3_000);
		const first = await t.service.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			PLAIN_AGENT,
		);
		const results = await Promise.allSettled([
			t.service.openLane("host", TERMINAL, TEAM_SESSION, PLAIN_AGENT),
			t.service.openLane("host", TERMINAL, TEAM_SESSION, PLAIN_AGENT),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(
			results.filter(
				(r) =>
					r.status === "rejected" &&
					(r.reason as { code?: string }).code === "CONFLICT",
			),
		).toHaveLength(1);
		first.close();
		view.close();
		t.service.stop();
	});

	it("a lane viewer that fell behind is told why the lane ended", async () => {
		const t = setup({ maxQueued: 2 });
		const view = await t.service.open("host", TERMINAL);
		await t.time.run(3_000);
		const lane = await t.service.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			PLAIN_AGENT,
		);
		for (let i = 0; i < 3; i++) {
			appendFileSync(
				join(home, subagentFile),
				`${JSON.stringify({ type: "assistant", uuid: `ov${i}`, isSidechain: true, agentId: PLAIN_AGENT, sessionId: TEAM_SESSION, timestamp: "2026-01-02T11:00:00.000Z", message: { role: "assistant", id: `m-ov${i}`, content: [{ type: "text", text: "more" }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n`,
			);
			await t.time.run(750);
		}
		view.close();
		expect(lane.drain()).toEqual([
			{
				type: "lane-closed",
				sessionId: TEAM_SESSION,
				agentId: PLAIN_AGENT,
				reason: "watch-closed",
			},
		]);
		t.service.stop();
	});
});
