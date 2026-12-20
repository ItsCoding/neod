import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type CrewScan, scanCrew } from "./crew.js";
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
import { Follower, type FollowerIo } from "./follower.js";
import type { LaneMessage } from "./lanes.js";
import type { SpoolEvent } from "./plugin/spool.js";
import type { OtherPane, Resolved } from "./probe.js";
import type { ViewMessage } from "./wire.js";

// The follower with a crew: an in-memory FollowerIo over the real-shaped fixture home. The crew script really runs (POSIX sh, HOME
// = the fixture home), the transcript reads slice the files the way the machine's reader does.

const NOW_MS = 1_800_000_000_000;
const OTHER = "66666666-6666-4666-8666-666666666666";
const mainPath = `.claude/projects/${TEAM_PROJECT}/${TEAM_SESSION}.jsonl`;

let home: string;
beforeAll(async () => {
	home = await teamHome();
});

const resolved = (
	id: string,
	status: "busy" | "idle" = "idle",
	others: OtherPane[] = [],
): Extract<Resolved, { ok: true }> => ({
	ok: true,
	ambiguous: false,
	paneId: "%0",
	serverPid: 7,
	others,
	transcript: `.claude/projects/${TEAM_PROJECT}/${id}.jsonl`,
	session: { pid: 101, sessionId: id, cwd: "/work/team", startedAt: 1, status },
});

interface Fake {
	io: FollowerIo;
	prefers: Array<string | undefined>;
	scans: number;
	hints: { since: number }[];
	reads: string[];
	failScan: boolean;
	failRead: (path: string) => boolean;
	incomplete: boolean;
	answer: Resolved;
}

function fake(): Fake {
	const f: Fake = {
		prefers: [],
		scans: 0,
		hints: [],
		reads: [],
		failScan: false,
		failRead: () => false,
		incomplete: false,
		answer: resolved(TEAM_SESSION),
		io: {
			now: () => NOW_MS,
			async probe(prefer) {
				f.prefers.push(prefer);
				return f.answer;
			},
			async scan(transcript, hint) {
				f.scans += 1;
				f.hints.push(hint);
				if (f.failScan) throw new Error("ssh: reset");
				const scan: CrewScan = await scanCrew(
					async (o) => {
						const r = spawnSync(
							"/bin/sh",
							["-c", o.script, "neo-script", ...(o.args ?? [])],
							{
								env: { PATH: process.env.PATH, HOME: home },
								encoding: "utf8",
							},
						);
						return {
							code: r.status ?? -1,
							stdout: r.stdout,
							stderr: r.stderr,
						} as never;
					},
					undefined,
					transcript,
					hint,
				);
				return f.incomplete ? { ...scan, complete: false } : scan;
			},
			async read({ path, from, maxBytes, fromEnd }) {
				f.reads.push(path);
				if (f.failRead(path)) throw new Error("ssh: reset");
				let size: number;
				try {
					size = statSync(join(home, path)).size;
				} catch {
					return null;
				}
				const start = fromEnd ? Math.max(0, size - maxBytes) : from;
				return {
					ino: "1",
					size,
					start,
					bytes: readFileSync(join(home, path)).subarray(
						start,
						start + maxBytes,
					),
				};
			},
		},
	};
	return f;
}

const collect = (f: Follower) => {
	const got: ViewMessage[] = [];
	f.onMessage((m) => got.push(m));
	return got;
};
const crews = (got: ViewMessage[]) => got.filter((m) => m.type === "crew");
const laneCollect = (lane: {
	onMessage(l: (m: LaneMessage) => void): unknown;
}) => {
	const got: LaneMessage[] = [];
	lane.onMessage((m) => got.push(m));
	return got;
};

describe("Follower crew", () => {
	it("a scan links the agents and sends the crew once; an unchanged scan sends nothing", async () => {
		const io = fake();
		const f = new Follower(io.io);
		await f.start();
		expect(f.snapshot().crew).toEqual(EMPTY_CREW);
		const got = collect(f);
		await f.scanOnce();
		const summaryAgents = got.flatMap((m) =>
			m.type === "patches"
				? m.patches.flatMap((p) =>
						p.op === "summary" && p.changes.agents ? [p.changes.agents] : [],
					)
				: [],
		);
		expect(Object.assign({}, ...summaryAgents)).toMatchObject({
			[PLAIN_AGENT]: { toolCallId: "toolu_plain1" },
			[NESTED_AGENT]: {
				toolCallId: "toolu_nested1",
				parentAgentId: PLAIN_AGENT,
			},
		});
		expect(crews(got)).toHaveLength(1);
		const crew = f.snapshot().crew;
		expect(crew.team?.name).toBe(TEAM_NAME);
		expect(crew.team?.members.map((m) => m.name)).toEqual(["scout", "critic"]);
		expect(crew.team?.members.map((m) => m.lane)).toEqual([
			SCOUT_SESSION,
			CRITIC_SESSION,
		]);
		expect(crew.tasks.map((t) => t.id)).toEqual(["1", "2", "3"]);
		got.length = 0;
		await f.scanOnce();
		expect(got).toEqual([]);
	});

	it("probes with the followed pane as the preferred one", async () => {
		const io = fake();
		const f = new Follower(io.io);
		await f.start();
		await f.probeOnce();
		expect(io.prefers).toEqual([undefined, "%0"]);
	});

	it("opens a lane only for a listed agent and builds its path itself", async () => {
		const io = fake();
		const f = new Follower(io.io, { maxLanes: 2 });
		await f.start();
		// a follower that has not looked yet looks before it answers; when the machine cannot be asked it says so
		io.failScan = true;
		await expect(f.openLane(TEAM_SESSION, PLAIN_AGENT)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		io.failScan = false;
		expect(io.scans).toBe(1);
		const lane = await f.openLane(TEAM_SESSION, PLAIN_AGENT);
		expect(io.scans).toBe(2);
		expect(io.reads).toContain(
			`.claude/projects/${TEAM_PROJECT}/${TEAM_SESSION}/subagents/agent-${PLAIN_AGENT}.jsonl`,
		);
		expect(lane.snapshot().items.length).toBeGreaterThan(0);
		expect(await f.openLane(TEAM_SESSION, PLAIN_AGENT)).toBe(lane);
		await expect(
			f.openLane(TEAM_SESSION, "a9999999999999999"),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "No such agent",
		});
		await expect(f.openLane(OTHER, PLAIN_AGENT)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "The conversation changed",
		});
		await expect(f.openLane(TEAM_SESSION, "../etc")).rejects.toMatchObject({
			code: "INVALID",
		});
		const mate = await f.openLane(TEAM_SESSION, SCOUT_SESSION);
		expect(io.reads).toContain(
			`.claude/projects/${TEAM_PROJECT}/${SCOUT_SESSION}.jsonl`,
		);
		expect(mate.snapshot().items.length).toBeGreaterThan(0);
		await expect(f.openLane(TEAM_SESSION, NESTED_AGENT)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Too many agent views are open",
		});
		f.closeLane(PLAIN_AGENT);
		expect(lane.closed).toBe(true);
		await expect(f.openLane(TEAM_SESSION, NESTED_AGENT)).resolves.toBeDefined();
	});

	it("polls open lanes and a failing lane does not make the session unreachable", async () => {
		const io = fake();
		const f = new Follower(io.io);
		await f.start();
		await f.scanOnce();
		const lane = await f.openLane(TEAM_SESSION, PLAIN_AGENT);
		const before = io.reads.length;
		await f.pollOnce();
		expect(io.reads.length).toBeGreaterThan(before);
		io.failRead = (path) => path.includes("subagents");
		await f.pollOnce();
		expect(lane.failing).toBe(true);
		expect(f.pollFailing).toBe(false);
		expect(f.status.state).not.toBe("unreachable");
		io.failRead = () => false;
		await f.pollOnce();
		expect(lane.failing).toBe(false);
	});

	it("/clear closes the open lanes and starts a fresh crew", async () => {
		const io = fake();
		const f = new Follower(io.io);
		await f.start();
		await f.scanOnce();
		const lane = await f.openLane(TEAM_SESSION, PLAIN_AGENT);
		const laneGot = laneCollect(lane);
		const got = collect(f);
		io.answer = resolved(OTHER);
		await f.probeOnce();
		expect(laneGot).toEqual([
			{
				type: "lane-closed",
				sessionId: TEAM_SESSION,
				agentId: PLAIN_AGENT,
				reason: "session-changed",
			},
		]);
		const snap = got.find((m) => m.type === "snapshot");
		expect(snap).toMatchObject({ sessionId: OTHER, crew: EMPTY_CREW });
		await expect(f.openLane(OTHER, PLAIN_AGENT)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("a hook event of the lead or a teammate is folded in; one of another session is not", async () => {
		const io = fake();
		const f = new Follower(io.io);
		await f.start();
		await f.scanOnce();
		const got = collect(f);
		const idle = (session: string): SpoolEvent =>
			({
				event: "TeammateIdle",
				at: NOW_MS / 1000,
				session,
				teammate: "critic",
			}) as SpoolEvent;
		await f.hookEvent(idle(OTHER));
		expect(crews(got)).toHaveLength(0);
		await f.hookEvent(idle(TEAM_SESSION));
		const sent = crews(got);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ type: "crew", sessionId: TEAM_SESSION });
		expect(f.snapshot().crew.needs.map((n) => n.id)).toContain(
			"mate-idle:critic",
		);
		await f.hookEvent(idle(TEAM_SESSION));
		expect(crews(got)).toHaveLength(1);
	});

	it("an incomplete scan keeps the crew and a failing scan only marks scanFailing", async () => {
		const io = fake();
		const f = new Follower(io.io);
		await f.start();
		io.incomplete = true;
		await f.scanOnce();
		expect(f.snapshot().crew).toEqual(EMPTY_CREW);
		io.incomplete = false;
		await f.scanOnce();
		const crew = f.snapshot().crew;
		io.failScan = true;
		await f.scanOnce();
		expect(f.scanFailing).toBe(true);
		expect(f.status.state).not.toBe("unreachable");
		expect(f.snapshot().crew).toEqual(crew);
		io.failScan = false;
		await f.scanOnce();
		expect(f.scanFailing).toBe(false);
	});

	it("closeLanes ends every lane with the reason", async () => {
		const io = fake();
		const f = new Follower(io.io);
		await f.start();
		await f.scanOnce();
		const lane = await f.openLane(TEAM_SESSION, PLAIN_AGENT);
		const laneGot = laneCollect(lane);
		f.closeLanes("watch-closed");
		expect(laneGot).toMatchObject([
			{ type: "lane-closed", reason: "watch-closed" },
		]);
		expect(io.reads.includes(mainPath)).toBe(true);
	});

	it("tells the crew script when the lead started, so older teammate transcripts are not looked at", async () => {
		const io = fake();
		io.answer = {
			...resolved(TEAM_SESSION),
			session: {
				...resolved(TEAM_SESSION).session,
				startedAt: 1_795_000_000_500,
			},
		} as Resolved;
		const f = new Follower(io.io);
		await f.start();
		await f.scanOnce();
		expect(io.hints).toEqual([{ since: 1_795_000_000 }]);
	});

	it("a teammate's own hook event, which names no teammate, is folded in under its name; a backlog event from before the process is not", async () => {
		// the teammates' transcripts were written after the lead's process started
		for (const id of [SCOUT_SESSION, CRITIC_SESSION]) {
			const when = new Date(NOW_MS - 600_000);
			utimesSync(
				join(home, `.claude/projects/${TEAM_PROJECT}/${id}.jsonl`),
				when,
				when,
			);
		}
		const io = fake();
		io.answer = {
			...resolved(TEAM_SESSION),
			session: {
				...resolved(TEAM_SESSION).session,
				startedAt: NOW_MS - 3_600_000,
			},
		} as Resolved;
		const f = new Follower(io.io);
		await f.start();
		await f.scanOnce();
		const member = (name: string) =>
			f.snapshot().crew.team?.members.find((m) => m.name === name);
		const at = NOW_MS / 1000;
		await f.hookEvent({
			event: "TeammateIdle",
			at,
			session: TEAM_SESSION,
			teammate: "critic",
		} as SpoolEvent);
		expect(member("critic")?.state).toBe("idle");
		// the teammate's own process reports a tool use, with its own session id and no teammate name
		await f.hookEvent({
			event: "PreToolUse",
			at: at + 5,
			session: CRITIC_SESSION,
		} as SpoolEvent);
		expect(member("critic")?.state).toBe("busy");
		// an event from before the Claude process started (the hub's backlog) changes nothing
		await f.hookEvent({
			event: "TeammateIdle",
			at: at - 7_200,
			session: TEAM_SESSION,
			teammate: "critic",
		} as SpoolEvent);
		expect(member("critic")?.state).toBe("busy");
	});

	it("knows only the teammates of its own team", async () => {
		const io = fake();
		const f = new Follower(io.io);
		await f.start();
		// the machine listed a teammate of another team in the same folder
		const real = io.io.scan;
		const other = "77777777-7777-4777-8777-777777777777";
		io.io.scan = async (transcript, hint) => {
			const scan = await (real as NonNullable<typeof real>)(transcript, hint);
			return {
				...scan,
				mates: [
					...scan.mates,
					{
						sessionId: other,
						ino: "9",
						size: 1,
						mtime: 1,
						name: "old",
						teamName: "session-aaaaaaaa",
					},
				],
			};
		};
		await f.scanOnce();
		await expect(f.openLane(TEAM_SESSION, other)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(f.snapshot().crew.team?.members.map((m) => m.name)).toEqual([
			"scout",
			"critic",
		]);
	});

	it("an older team of the same folder never wipes the task list or raises a task done", async () => {
		// yesterday's team: another lead, its own list of one finished task, a teammate transcript, the newest team folder
		const claude = join(home, ".claude");
		mkdirSync(join(claude, "teams", "session-aaaaaaaa"), { recursive: true });
		writeFileSync(
			join(claude, "teams", "session-aaaaaaaa", "config.json"),
			JSON.stringify({
				name: "session-aaaaaaaa",
				leadSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
				members: [{ name: "old", backendType: "tmux" }],
			}),
		);
		mkdirSync(join(claude, "tasks", "session-aaaaaaaa"), { recursive: true });
		writeFileSync(
			join(claude, "tasks", "session-aaaaaaaa", "1.json"),
			JSON.stringify({ id: "1", subject: "OLD", status: "completed" }),
		);
		writeFileSync(
			join(
				claude,
				"projects",
				TEAM_PROJECT,
				"77777777-7777-4777-8777-777777777777.jsonl",
			),
			'{"agentName":"old","teamName":"session-aaaaaaaa"}\n',
		);
		const later = new Date(NOW_MS - 1_000);
		utimesSync(join(claude, "teams", "session-aaaaaaaa"), later, later);
		utimesSync(
			join(claude, "teams", "session-aaaaaaaa", "config.json"),
			later,
			later,
		);
		const io = fake();
		const f = new Follower(io.io);
		await f.start();
		for (let i = 0; i < 4; i++) {
			await f.scanOnce();
			const crew = f.snapshot().crew;
			expect(
				crew.tasks.map((t) => t.id),
				`scan ${i}`,
			).toEqual(["1", "2", "3"]);
			expect(crew.team?.name).toBe(TEAM_NAME);
			expect(
				crew.needs.filter((n) => n.kind === "task-completed"),
				`scan ${i}`,
			).toEqual([]);
			expect(JSON.stringify(crew)).not.toContain("OLD");
		}
	});

	it("the snapshot keeps the whole message under the cap with a full crew and a thread that fills its budget", async () => {
		const cap = 160 * 1024;
		// a long thread: the lead wrote 60 answers of 6 KiB each
		const big = Array.from({ length: 60 }, (_, i) =>
			JSON.stringify({
				isSidechain: false,
				sessionId: TEAM_SESSION,
				version: "2.1.353",
				cwd: "/work/team",
				type: "assistant",
				requestId: `req-big-${i}`,
				message: {
					model: "claude-haiku-5-5",
					id: `msg-big-${i}`,
					type: "message",
					role: "assistant",
					content: [{ type: "text", text: `${i} ${"w".repeat(6_000)}` }],
					stop_reason: "end_turn",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
				uuid: `big-${i}`,
				timestamp: `2026-12-19T10:${String(i % 60).padStart(2, "0")}:00.000Z`,
			}),
		).join("\n");
		appendFileSync(join(home, mainPath), `\n${big}\n`);
		const io = fake();
		const f = new Follower(io.io, { messageBytes: cap });
		await f.start();
		const real = io.io.scan;
		io.io.scan = async (transcript, hint) => {
			const scan = await (real as NonNullable<typeof real>)(transcript, hint);
			const members = Array.from({ length: 32 }, (_, i) => ({
				name: `m${i}`.padEnd(60, "x"),
				active: false,
			}));
			return {
				...scan,
				team: scan.team && { ...scan.team, members },
				tasks: [
					{
						list: TEAM_NAME,
						items: Array.from({ length: 100 }, (_, i) => ({
							id: String(i + 1),
							subject: "s".repeat(200),
							status: "pending" as const,
							blockedBy: [],
							activeForm: "f".repeat(200),
						})),
					},
				],
			};
		};
		await f.scanOnce();
		const snapshot = f.snapshot();
		expect(snapshot.crew.tasks).toHaveLength(100);
		// the thread is cut to what is left of the cap, not past it
		expect(snapshot.items.length).toBeGreaterThan(0);
		expect(snapshot.olderCursor).not.toBeNull();
		expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(cap);
	});
});
