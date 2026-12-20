import { describe, expect, it } from "vitest";
import {
	agentIdOfFile,
	descendantPids,
	encodeProjectDir,
	followTarget,
	newestTranscript,
	parseAgentsJson,
	parseLiveSession,
	parsePs,
	parseSubagentMeta,
	resolvePaneSession,
	transcriptPaths,
} from "./locate.js";

const SID = "11111111-1111-4111-8111-111111111111";
const entry = (over: Record<string, unknown> = {}) => ({
	pid: 500,
	sessionId: SID,
	cwd: "/work/demo",
	startedAt: 1000,
	version: "2.1.349",
	kind: "interactive",
	status: "idle",
	...over,
});

describe("parseLiveSession of Claude Code 2.1.353's registry entry", () => {
	const real = {
		pid: 290,
		sessionId: "11111111-1111-4111-8111-111111111111",
		cwd: "/home/user/cv-scratch",
		startedAt: 1_797_643_507_378,
		status: "waiting",
		waitingFor: "permission prompt",
		updatedAt: 1_797_643_539_319,
		statusUpdatedAt: 1_797_643_538_777,
		tmux: "neo-zyxwvutsrq:@0.%0",
		kind: "interactive",
		entrypoint: "cli",
		peerProtocol: 1,
		peerFeatures: ["a"],
		name: "x",
		nameSince: 1,
		nameSource: "auto",
		pidDomain: "host",
		asksForConvertedSkills: false,
	};

	it("keeps statusUpdatedAt and the tmux key and ignores the other new keys", () => {
		expect(parseLiveSession(real)).toMatchObject({
			pid: 290,
			status: "waiting",
			updatedAt: 1_797_643_539_319,
			statusUpdatedAt: 1_797_643_538_777,
			tmux: "neo-zyxwvutsrq:@0.%0",
		});
		expect(parseLiveSession(real)).not.toHaveProperty("peerProtocol");
	});

	it("an older version without them still parses", () => {
		const { statusUpdatedAt, tmux, ...older } = real;
		const parsed = parseLiveSession(older);
		expect(parsed).toMatchObject({ pid: 290, updatedAt: 1_797_643_539_319 });
		expect(parsed).not.toHaveProperty("statusUpdatedAt");
		expect(parsed).not.toHaveProperty("tmux");
	});

	it("a tmux value that is not session:window.pane is dropped", () => {
		expect(
			parseLiveSession({ ...real, tmux: "x; rm -rf /" }),
		).not.toHaveProperty("tmux");
	});
});

describe("parseLiveSession", () => {
	it("reads a registry entry", () => {
		expect(
			parseLiveSession(
				entry({
					status: "waiting",
					waitingFor: "permission prompt",
					name: "demo",
				}),
			),
		).toMatchObject({
			pid: 500,
			sessionId: SID,
			status: "waiting",
			waitingFor: "permission prompt",
			name: "demo",
		});
	});

	it("maps an unknown status to unknown, and rejects an entry without a pid, a uuid or an absolute cwd", () => {
		expect(parseLiveSession(entry({ status: "sleeping" }))?.status).toBe(
			"unknown",
		);
		expect(parseLiveSession(entry({ pid: 0 }))).toBeNull();
		expect(parseLiveSession(entry({ sessionId: "../../etc" }))).toBeNull();
		expect(parseLiveSession(entry({ cwd: "relative" }))).toBeNull();
		expect(parseLiveSession("nope")).toBeNull();
	});
});

describe("parseAgentsJson", () => {
	it("keeps the live sessions of `claude agents --json` and drops the rest", () => {
		const text = JSON.stringify([
			entry(),
			{
				kind: "background",
				id: "7c5dcf5d",
				state: "done",
				cwd: "/x",
				startedAt: 5,
			},
			entry({ pid: 501, status: "busy" }),
		]);
		expect(parseAgentsJson(text).map((s) => [s.pid, s.status])).toEqual([
			[500, "idle"],
			[501, "busy"],
		]);
		expect(parseAgentsJson("not json")).toEqual([]);
		expect(parseAgentsJson("{}")).toEqual([]);
	});
});

describe("process tree to session", () => {
	const ps = parsePs(`
    1     0 /sbin/init
  300     1 tmux -u -L neo new-session
  310   300 -bash
  500   310 claude
  510   500 node some-mcp-server.js
  600     1 -bash
  610   600 claude
`);

	it("parses ps output", () => {
		expect(ps).toHaveLength(7);
		expect(ps[3]).toEqual({ pid: 500, ppid: 310, args: "claude" });
	});

	it("parses ps rows without args", () => {
		expect(parsePs(" 10 1\n 11 10\n")).toEqual([
			{ pid: 10, ppid: 1, args: "" },
			{ pid: 11, ppid: 10, args: "" },
		]);
	});

	it("collects the descendants", () => {
		expect([...descendantPids(ps, 310)].sort((a, b) => a - b)).toEqual([
			310, 500, 510,
		]);
	});

	it("finds the session of a pane by the registry, not by process name", () => {
		const registry = [
			parseLiveSession(entry({ pid: 500 })),
			parseLiveSession(
				entry({ pid: 610, sessionId: "22222222-2222-4222-8222-222222222222" }),
			),
		].flatMap((s) => (s ? [s] : []));
		const found = resolvePaneSession({ panePid: 310, ps, registry });
		expect(found).toMatchObject({
			ok: true,
			ambiguous: false,
			session: { pid: 500, sessionId: SID },
		});
		const other = resolvePaneSession({ panePid: 600, ps, registry });
		expect(other).toMatchObject({ ok: true, session: { pid: 610 } });
	});

	it("ignores a registry file of a process that is gone", () => {
		const registry = [parseLiveSession(entry({ pid: 777 }))].flatMap((s) =>
			s ? [s] : [],
		);
		expect(resolvePaneSession({ panePid: 310, ps, registry })).toEqual({
			ok: false,
			reason: "no-claude-in-pane",
		});
	});

	it("says so when the pane's own process is gone", () => {
		expect(resolvePaneSession({ panePid: 999, ps, registry: [] })).toEqual({
			ok: false,
			reason: "pane-process-gone",
		});
	});

	it("flags two sessions below one pane and returns the newest", () => {
		const nested = parsePs("310 1 -bash\n500 310 claude\n520 500 claude");
		const registry = [
			parseLiveSession(entry({ pid: 500, startedAt: 10 })),
			parseLiveSession(
				entry({
					pid: 520,
					startedAt: 20,
					sessionId: "33333333-3333-4333-8333-333333333333",
				}),
			),
		].flatMap((s) => (s ? [s] : []));
		const found = resolvePaneSession({ panePid: 310, ps: nested, registry });
		expect(found).toMatchObject({
			ok: true,
			ambiguous: true,
			session: { pid: 520 },
		});
	});
});

describe("paths", () => {
	it("encodes a project folder the way Claude Code names it", () => {
		expect(encodeProjectDir("/home/dev/my.app_v2")).toBe("-home-dev-my-app-v2");
	});

	it("builds the transcript paths from a validated session id only", () => {
		expect(transcriptPaths("/home/dev/.claude", "/work/demo", SID)).toEqual({
			main: `/home/dev/.claude/projects/-work-demo/${SID}.jsonl`,
			subagentsDir: `/home/dev/.claude/projects/-work-demo/${SID}/subagents`,
			toolResultsDir: `/home/dev/.claude/projects/-work-demo/${SID}/tool-results`,
		});
		expect(
			transcriptPaths("/h/.claude", "/work", "../../etc/passwd"),
		).toBeNull();
	});

	it("recognizes subagent file names", () => {
		expect(agentIdOfFile("agent-a1b2c3.jsonl")).toEqual({
			agentId: "a1b2c3",
			kind: "transcript",
		});
		expect(agentIdOfFile("agent-a1b2c3.meta.json")).toEqual({
			agentId: "a1b2c3",
			kind: "meta",
		});
		expect(agentIdOfFile("agent-../x.jsonl")).toBeNull();
		expect(agentIdOfFile("notes.txt")).toBeNull();
	});

	it("reads a subagent meta file", () => {
		expect(
			parseSubagentMeta(
				'{"agentType":"Explore","toolUseId":"toolu_1","finished":false,"extra":1}',
			),
		).toEqual({
			agentType: "Explore",
			toolUseId: "toolu_1",
			finished: false,
		});
		expect(parseSubagentMeta("nope")).toBeNull();
	});
});

describe("fallback and switching", () => {
	it("picks the newest transcript written since the process started", () => {
		const files = [
			{ name: `${SID}.jsonl`, mtimeMs: 100 },
			{ name: "22222222-2222-4222-8222-222222222222.jsonl", mtimeMs: 300 },
			{ name: "notes.md", mtimeMs: 900 },
		];
		expect(newestTranscript(files, 200)).toBe(
			"22222222-2222-4222-8222-222222222222",
		);
		expect(newestTranscript(files, 400)).toBeNull();
	});

	it("tells the follower to switch files after /clear (a new session id)", () => {
		const live = parseLiveSession(entry());
		if (!live) throw new Error("fixture");
		expect(followTarget(SID, live)).toEqual({ switchTo: null });
		expect(followTarget("44444444-4444-4444-8444-444444444444", live)).toEqual({
			switchTo: SID,
		});
		expect(followTarget(null, live)).toEqual({ switchTo: SID });
	});
});
