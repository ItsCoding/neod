import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createMockTerminal } from "@neo/host";
import { afterEach, describe, expect, it } from "vitest";
import { CREW_SCRIPT } from "./crew.js";
import { EMPTY_CREW } from "./crew-state.js";
import {
	CRITIC_SESSION,
	NESTED_AGENT,
	PLAIN_AGENT,
	SCOUT_SESSION,
	TEAM_NAME,
	TEAM_PROJECT,
	TEAM_SESSION,
	teamHome,
} from "./fixtures/team.js";
import type { LaneMessage } from "./lanes.js";
import type { ThreadItem } from "./model.js";
import { PROBE_SCRIPT } from "./probe.js";
import { ClaudeViewService, type Timers } from "./service.js";
import type { CrewState, ViewMessage } from "./wire.js";

// The automated end-to-end test with fakes: the service over a real-shaped agent-team home. The reader and the crew script
// are the real shell scripts running under /bin/sh with HOME = the fixture home; only the probe's answer is canned (panes %0 for the
// lead, %1 and %2 for the tmux teammates, which have no registry file, as in Claude Code 2.1.353).

const TERMINAL = "abcdefghij";
const NEW_SESSION = "66666666-6666-4666-8666-666666666666";
const MESSAGE_BYTES = 512 * 1024;
const OTHER_PROJECT = `.claude/projects/${TEAM_PROJECT}`;
const subagent = (id: string, ext = "jsonl") =>
	`${OTHER_PROJECT}/${TEAM_SESSION}/subagents/agent-${id}.${ext}`;

/**
 * Manual timers. The reader and the crew script are real child processes, so "settled" means: every call in flight has ended and
 * none started for a few turns of the event loop in a row. A call is waited for itself, however long it takes: a count of turns
 * passes while a slow machine is still running the script.
 */
function fakeTimers(inflight: ReadonlySet<Promise<unknown>>) {
	let now = 0;
	let nextId = 1;
	const pending = new Map<number, { at: number; fn: () => void }>();
	const settle = async () => {
		let quiet = 0;
		while (quiet < 25) {
			if (inflight.size > 0) {
				await Promise.allSettled(inflight);
				quiet = 0;
			} else {
				await new Promise((r) => setImmediate(r));
				quiet += 1;
			}
		}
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

/** The probe's answer: the lead in pane %0 (the registry file of the fixture), two teammates in %1 and %2 without a registry. */
const probeOut = (session: string, registry: string) =>
	[
		"pane 100 %0 7",
		`reg ${JSON.stringify({ ...JSON.parse(registry), sessionId: session })}`,
		"ps 100 1",
		"ps 101 100",
		"pane 200 %1 7",
		"ps 200 1",
		"ps 201 200",
		"pane 300 %2 7",
		"ps 300 1",
		"ps 301 300",
		"end",
		"",
	].join("\n");

/** A local copy of what the web store does with these messages: the server test never imports web code. */
class Folded {
	items: ThreadItem[] = [];
	agents: Record<string, { finished?: boolean }> = {};
	crew: CrewState | null = null;
	apply(message: ViewMessage): void {
		if (message.type === "snapshot") {
			this.items = message.items.filter((i) => i.lane === "main");
			this.agents = message.summary.agents;
			this.crew = message.crew;
		} else if (message.type === "crew") this.crew = message.crew;
		else if (message.type === "patches")
			for (const p of message.patches) {
				if (p.op === "append" && p.lane === "main") {
					if (!this.items.some((i) => i.id === p.item.id))
						this.items.push(p.item);
				} else if (p.op === "patch" && p.lane === "main") {
					const at = this.items.findIndex((i) => i.id === p.id);
					if (at >= 0)
						this.items[at] = { ...this.items[at], ...p.changes } as ThreadItem;
				} else if (p.op === "summary" && p.changes.agents)
					this.agents = { ...this.agents, ...p.changes.agents };
			}
	}
}

interface Setup {
	home: string;
	svc: ClaudeViewService;
	run: (ms: number) => Promise<void>;
	setSession: (id: string) => void;
	crewCalls: () => number;
	all: ViewMessage[];
}
const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

async function setup(prepare?: (home: string) => void): Promise<Setup> {
	const home = await teamHome();
	prepare?.(home);
	const mock = createMockTerminal(undefined, {
		env: { PATH: process.env.PATH, HOME: home },
	});
	let session = TEAM_SESSION;
	let crewCalls = 0;
	const inflight = new Set<Promise<unknown>>();
	const clock = fakeTimers(inflight);
	const tracked = <T>(work: () => Promise<T>): Promise<T> => {
		const running = work();
		inflight.add(running);
		const done = () => inflight.delete(running);
		running.then(done, done);
		return running;
	};
	const svc = new ClaudeViewService({
		driver: () => ({
			runScript: (o) =>
				tracked(async () => {
					if (o.script === PROBE_SCRIPT)
						return {
							code: 0,
							stdout: probeOut(
								session,
								readFileSync(join(home, ".claude/sessions/101.json"), "utf8"),
							),
							stderr: "",
						};
					if (o.script !== CREW_SCRIPT) throw new Error("unexpected script");
					crewCalls += 1;
					const r = spawnSync(
						"/bin/sh",
						["-c", o.script, "neo-script", ...(o.args ?? [])],
						{
							env: { PATH: process.env.PATH, HOME: home },
							encoding: "utf8",
							maxBuffer: 16 * 1024 * 1024,
						},
					);
					return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
				}),
			readClaudeTranscript: (options) =>
				tracked(async () => {
					if (!mock.readClaudeTranscript) throw new Error("no reader");
					return mock.readClaudeTranscript(options);
				}),
		}),
		timers: clock.timers,
		now: () => 1_800_000_000_000,
	});
	stops.push(() => svc.stop());
	return {
		home,
		svc,
		run: clock.run,
		setSession: (id) => {
			session = id;
		},
		crewCalls: () => crewCalls,
		all: [],
	};
}

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const names = (crew: CrewState | null) =>
	crew?.team?.members.map((m) => [m.name, m.color, m.state, m.lane]);

describe("an agent-team session (fakes)", () => {
	it("is readable end to end", async () => {
		const t = await setup();
		const handle = await t.svc.open("host", TERMINAL);
		const view = new Folded();
		for (const m of handle.drain()) view.apply(m);
		await t.run(3_000);
		for (const m of handle.drain()) view.apply(m);
		expect(names(view.crew)).toEqual([
			["scout", "blue", "idle", SCOUT_SESSION],
			["critic", "green", "busy", CRITIC_SESSION],
		]);
		expect(view.crew?.team?.name).toBe(TEAM_NAME);
		expect(view.crew?.tasks.map((x) => [x.id, x.status, x.owner])).toEqual([
			["1", "completed", "scout"],
			["2", "in_progress", undefined],
			["3", "pending", undefined],
		]);
		expect(view.crew?.needs.map((n) => n.id)).toEqual(["mate-idle:scout"]);
		expect(
			view.items.find(
				(i) => i.kind === "user-message" && i.origin === "teammate",
			),
		).toMatchObject({ from: "scout", color: "blue" });
		expect(view.items.find((i) => i.kind === "task-notice")).toMatchObject({
			taskId: PLAIN_AGENT,
			status: "completed",
		});
		const tools = view.items.filter((i) => i.kind === "tool-call");
		expect(tools.map((i) => i.name)).toEqual(
			expect.arrayContaining([
				"Agent",
				"TaskCreate",
				"TaskUpdate",
				"SendMessage",
			]),
		);
		// the plain agent's card is linked to its transcript, the teammates' are found through the team
		expect(
			tools.find((i) => i.id === "toolu_plain1" && "agentId" in i),
		).toMatchObject({ agentId: PLAIN_AGENT });
		expect(view.agents[PLAIN_AGENT]).toMatchObject({ finished: true });
	});

	it("a teammate lane opens live and follows appends", async () => {
		const t = await setup();
		const handle = await t.svc.open("host", TERMINAL);
		await t.run(3_000);
		const lane = await t.svc.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			SCOUT_SESSION,
		);
		const first = lane.drain();
		expect(first[0]).toMatchObject({
			type: "lane-snapshot",
			agentId: SCOUT_SESSION,
		});
		expect((first[0] as { items: unknown[] }).items.length).toBeGreaterThan(0);
		appendFileSync(
			join(t.home, OTHER_PROJECT, `${SCOUT_SESSION}.jsonl`),
			`${JSON.stringify({ type: "assistant", uuid: "late1", agentName: "scout", teamName: TEAM_NAME, sessionId: SCOUT_SESSION, timestamp: "2026-01-02T12:00:00.000Z", message: { role: "assistant", id: "m-late1", content: [{ type: "text", text: "one more thing" }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n`,
		);
		await t.run(750);
		const got = lane.drain();
		expect(
			got.some(
				(m) =>
					m.type === "lane-patches" &&
					JSON.stringify(m).includes("one more thing"),
			),
		).toBe(true);
		lane.close();
		handle.close();
	});

	it("a nested agent opens from inside its parent's lane", async () => {
		const t = await setup();
		await t.svc.open("host", TERMINAL);
		await t.run(3_000);
		const parent = await t.svc.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			PLAIN_AGENT,
		);
		const snapshot = parent.drain()[0] as Extract<
			LaneMessage,
			{ type: "lane-snapshot" }
		>;
		const call = snapshot.items.find((i) => i.id === "toolu_nested1");
		expect(call).toMatchObject({ kind: "tool-call", agentId: NESTED_AGENT });
		const child = await t.svc.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			NESTED_AGENT,
		);
		expect(child.drain()[0]).toMatchObject({
			type: "lane-snapshot",
			agentId: NESTED_AGENT,
		});
	});

	it("an agent that finishes updates its card", async () => {
		const t = await setup();
		const handle = await t.svc.open("host", TERMINAL);
		const view = new Folded();
		await t.run(3_000);
		for (const m of handle.drain()) view.apply(m);
		expect(view.agents[NESTED_AGENT]?.finished).toBe(false);
		const metaPath = join(t.home, subagent(NESTED_AGENT, "meta.json"));
		writeFileSync(
			metaPath,
			readFileSync(metaPath, "utf8").replace(
				'"finished": false',
				'"finished": true',
			),
		);
		await t.run(3_000);
		const got = handle.drain();
		for (const m of got) view.apply(m);
		expect(view.agents[NESTED_AGENT]?.finished).toBe(true);
		expect(got.filter((m) => m.type === "crew")).toHaveLength(0);
	});

	it("a task done shows once in the needs", async () => {
		const t = await setup();
		const handle = await t.svc.open("host", TERMINAL);
		const view = new Folded();
		await t.run(3_000);
		for (const m of handle.drain()) view.apply(m);
		const taskPath = join(t.home, ".claude/tasks", TEAM_NAME, "2.json");
		writeFileSync(
			taskPath,
			readFileSync(taskPath, "utf8").replace('"in_progress"', '"completed"'),
		);
		await t.run(3_000);
		for (const m of handle.drain()) view.apply(m);
		expect(view.crew?.needs.filter((n) => n.id === "task:2")).toMatchObject([
			{ kind: "task-completed", detail: "say done" },
		]);
		await t.run(6_000);
		for (const m of handle.drain()) view.apply(m);
		expect(view.crew?.needs.filter((n) => n.id === "task:2")).toHaveLength(1);
	});

	it("/clear closes the open lanes and starts a new crew", async () => {
		const t = await setup();
		const handle = await t.svc.open("host", TERMINAL);
		await t.run(3_000);
		handle.drain();
		const lane = await t.svc.openLane(
			"host",
			TERMINAL,
			TEAM_SESSION,
			PLAIN_AGENT,
		);
		lane.drain();
		t.setSession(NEW_SESSION);
		await t.run(2_000);
		expect(lane.drain()).toEqual([
			{
				type: "lane-closed",
				sessionId: TEAM_SESSION,
				agentId: PLAIN_AGENT,
				reason: "session-changed",
			},
		]);
		const snap = handle.drain().find((m) => m.type === "snapshot");
		expect(snap).toMatchObject({ sessionId: NEW_SESSION, crew: EMPTY_CREW });
	});

	it("never reads outside ~/.claude for a hostile team name or a symlink", async () => {
		const secret = "SECRET-TEXT-OUTSIDE-CLAUDE";
		const t = await setup((home) => {
			const outside = join(home, "outside.json");
			writeFileSync(
				outside,
				JSON.stringify({
					name: TEAM_NAME,
					leadSessionId: TEAM_SESSION,
					members: [{ name: secret }],
				}),
			);
			// the team config is a symlink to a file outside ~/.claude, and so is one task file
			const config = join(home, ".claude/teams", TEAM_NAME, "config.json");
			rmSync(config);
			symlinkSync(outside, config);
			const task = join(home, ".claude/tasks", TEAM_NAME, "3.json");
			rmSync(task);
			symlinkSync(outside, task);
			// an agent with a transcript whose meta names a team and a tool call like a path
			writeFileSync(join(home, subagent("aevil1111111111111")), "");
			writeFileSync(
				join(home, subagent("aevil1111111111111", "meta.json")),
				JSON.stringify({
					description: "evil",
					teamName: "../../x",
					toolUseId: "../../x",
				}),
			);
		});
		const handle = await t.svc.open("host", TERMINAL);
		await t.run(9_000);
		const messages = handle.drain();
		const text = JSON.stringify(messages);
		expect(t.crewCalls()).toBeGreaterThan(0);
		// no symlink is followed: no secret in any message, and no team without its config
		expect(text).not.toContain(secret);
		const crew = messages.filter((m) => m.type === "crew");
		for (const m of crew)
			expect((m as { crew: CrewState }).crew.team).toBeNull();
		// the hostile names are not taken: the agent shows without a team name
		expect(text).not.toContain("../../x");
	});

	it("every message stays under 512 KiB with a full crew", async () => {
		const t = await setup((home) => {
			const dir = join(home, OTHER_PROJECT, TEAM_SESSION, "subagents");
			for (let i = 0; i < 64; i++) {
				const id = `a${String(i).padStart(16, "0")}`;
				writeFileSync(join(dir, `agent-${id}.jsonl`), "");
				writeFileSync(
					join(dir, `agent-${id}.meta.json`),
					JSON.stringify({
						agentType: "general-purpose",
						description: "d".repeat(1_400),
						toolUseId: `toolu_${i}`,
						finished: i % 2 === 0,
						spawnDepth: 1,
					}),
				);
			}
			const tasks = join(home, ".claude/tasks", TEAM_NAME);
			for (let i = 4; i < 70; i++)
				writeFileSync(
					join(tasks, `${i}.json`),
					JSON.stringify({
						id: String(i),
						subject: "s".repeat(200),
						description: "x",
						status: "pending",
						blocks: [],
						blockedBy: [],
					}),
				);
			const configPath = join(home, ".claude/teams", TEAM_NAME, "config.json");
			const config = JSON.parse(readFileSync(configPath, "utf8"));
			for (let i = 0; i < 40; i++)
				config.members.push({
					agentId: `m${i}@${TEAM_NAME}`,
					name: `mate${i}`,
					agentType: "general-purpose",
					backendType: "tmux",
					tmuxPaneId: `%${i + 10}`,
					color: "red",
					isActive: true,
				});
			writeFileSync(configPath, JSON.stringify(config));
		});
		const handle = await t.svc.open("host", TERMINAL);
		await t.run(3_000);
		const messages = handle.drain();
		expect(messages.some((m) => m.type === "crew")).toBe(true);
		for (const m of messages)
			expect(sizeOf(m)).toBeLessThanOrEqual(MESSAGE_BYTES);
		const crew = messages.find((m) => m.type === "crew") as { crew: CrewState };
		expect(crew.crew.team?.members.length).toBeLessThanOrEqual(32);
		expect(crew.crew.tasks.length).toBeLessThanOrEqual(100);
		expect(dirname(subagent("x"))).toContain("subagents");
	});
});
