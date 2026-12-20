import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	CREW_LIMITS,
	CREW_SCRIPT,
	crewArgs,
	MateCache,
	parseAgentMeta,
	parseCrew,
	parseTaskFile,
	parseTeamConfig,
	scanCrew,
	scopeCrew,
} from "./crew.js";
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

function runSh(script: string, args: string[], home: string) {
	const r = spawnSync("/bin/sh", ["-c", script, "neo-script", ...args], {
		env: { PATH: process.env.PATH, HOME: home },
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
	return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}
const ARGS = [TEAM_PROJECT.slice(0), TEAM_SESSION, "1"];

describe("the crew script", () => {
	it("lists the team's agents with their metas, the teammates, the team config and the task list", async () => {
		const home = await teamHome();
		const scan = parseCrew(runSh(CREW_SCRIPT, ARGS, home).stdout);
		expect(scan.complete).toBe(true);
		expect(scan.agents.map((a) => a.agentId).sort()).toEqual(
			[PLAIN_AGENT, NESTED_AGENT].sort(),
		);
		expect(
			scan.agents.find((a) => a.agentId === PLAIN_AGENT)?.meta,
		).toMatchObject({
			finished: true,
			toolUseId: "toolu_plain1",
			spawnDepth: 1,
		});
		expect(
			scan.agents.find((a) => a.agentId === NESTED_AGENT)?.meta,
		).toMatchObject({
			parentAgentId: PLAIN_AGENT,
			spawnDepth: 2,
		});
		expect(
			scan.mates.map((m) => [m.sessionId, m.name, m.teamName]).sort(),
		).toEqual(
			[
				[SCOUT_SESSION, "scout", TEAM_NAME],
				[CRITIC_SESSION, "critic", TEAM_NAME],
			].sort(),
		);
		expect(scan.team).toMatchObject({
			name: TEAM_NAME,
			leadSessionId: TEAM_SESSION,
			members: [
				{ name: "team-lead", lead: true, backend: "in-process" },
				{
					name: "scout",
					color: "blue",
					pane: "%1",
					backend: "tmux",
					active: false,
				},
				{ name: "critic", color: "green", pane: "%2", active: true },
			],
		});
		const list = scan.tasks.find((t) => t.list === TEAM_NAME);
		expect(list?.items.map((t) => [t.id, t.status])).toEqual([
			["1", "completed"],
			["2", "in_progress"],
			["3", "pending"],
		]);
		expect(list?.items[2]?.blockedBy).toEqual(["2"]);
		expect(JSON.stringify(scan)).not.toMatch(
			/\/work\/team|subscriptions|backendType/,
		);
	});

	it("finds the team itself: only a config that names this lead, never an older team of the same folder", async () => {
		const home = await teamHome();
		const claude = join(home, ".claude");
		// an older team of the same project folder: another lead, its own task list, its own teammate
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
		// the older team is the newest by mtime
		const later = new Date(Date.now() + 60_000);
		utimesSync(join(claude, "teams", "session-aaaaaaaa"), later, later);
		utimesSync(
			join(claude, "teams", "session-aaaaaaaa", "config.json"),
			later,
			later,
		);
		const out = runSh(CREW_SCRIPT, ARGS, home).stdout;
		expect(out).not.toContain("OLD");
		const scan = parseCrew(out);
		expect(scan.team?.name).toBe(TEAM_NAME);
		expect(scan.tasks.map((t) => t.list)).toEqual([TEAM_NAME]);
		// the scripts' mates may list the older team's teammate file; neo drops it (scopeCrew)
		const scoped = scopeCrew(scan, TEAM_SESSION);
		expect(scoped.mates.map((m) => m.name).sort()).toEqual(["critic", "scout"]);
	});

	it("reads teammate files only when a team config names this lead", async () => {
		const home = await teamHome();
		rmSync(join(home, ".claude", "teams"), { recursive: true });
		const scan = parseCrew(runSh(CREW_SCRIPT, ARGS, home).stdout);
		expect(scan.team).toBeNull();
		expect(scan.mates).toEqual([]);
		// the implicit task list is read all the same
		expect(scan.tasks.map((t) => t.list)).toEqual([TEAM_NAME]);
	});

	it("looks only at teammate files written since the lead started, at most 16, and never reads a known file again", async () => {
		const home = await teamHome();
		const project = join(home, ".claude", "projects", TEAM_PROJECT);
		const old = new Date(1_000_000_000_000);
		utimesSync(join(project, `${SCOUT_SESSION}.jsonl`), old, old);
		const since = String(Math.floor(Date.now() / 1000) - 3600);
		const first = parseCrew(
			runSh(CREW_SCRIPT, [TEAM_PROJECT, TEAM_SESSION, since, ""], home).stdout,
		);
		expect(first.mates.map((m) => m.name)).toEqual(["critic"]);
		// 30 more teammate-looking files: no more than 16 are looked at
		for (let i = 0; i < 30; i++)
			writeFileSync(
				join(
					project,
					`66666666-6666-4666-8666-${String(i).padStart(12, "0")}.jsonl`,
				),
				`{"agentName":"m${i}","teamName":"${TEAM_NAME}"}\n`,
			);
		const manyOut = runSh(
			CREW_SCRIPT,
			[TEAM_PROJECT, TEAM_SESSION, since, ""],
			home,
		).stdout;
		const many = parseCrew(manyOut);
		// the script's own output, not parseCrew's cut: it stops looking at the 17th file
		expect(manyOut.match(/^(mate|same) /gm)).toHaveLength(CREW_LIMITS.mates);
		expect(many.mates.length).toBeGreaterThan(0);
		expect(CREW_LIMITS.mates).toBe(16);
	});

	it("the cache: a teammate file whose size and mtime did not change is not read again (the script answers `same`)", async () => {
		const home = await teamHome();
		const project = join(home, ".claude", "projects", TEAM_PROJECT);
		const critic = join(project, `${CRITIC_SESSION}.jsonl`);
		const cache = new MateCache();
		const scan = async () => {
			const out = runSh(
				CREW_SCRIPT,
				[TEAM_PROJECT, TEAM_SESSION, "1", cache.known()],
				home,
			).stdout;
			return { out, scan: parseCrew(out, cache) };
		};
		const first = await scan();
		expect(first.out).toMatch(new RegExp(`^mate ${CRITIC_SESSION} `, "m"));
		expect(first.scan.mates.map((m) => m.name).sort()).toEqual([
			"critic",
			"scout",
		]);
		expect(cache.known().split(" ")).toHaveLength(2);
		// the file is changed behind the cache's back, size and mtime kept: the answer comes from the cache
		const before = statSync(critic);
		const text = (await import("node:fs")).readFileSync(critic, "utf8");
		writeFileSync(
			critic,
			text.replaceAll('"agentName":"critic"', '"agentName":"cretic"'),
		);
		utimesSync(critic, before.atime, before.mtime);
		const second = await scan();
		expect(second.out).toMatch(new RegExp(`^same ${CRITIC_SESSION} `, "m"));
		expect(second.out).not.toMatch(new RegExp(`^mate ${CRITIC_SESSION} `, "m"));
		expect(second.scan.mates.map((m) => m.name).sort()).toEqual([
			"critic",
			"scout",
		]);
		// it grows: size and mtime differ, the file is read again
		appendFileSync(critic, "{}\n");
		const third = await scan();
		expect(third.out).toMatch(new RegExp(`^mate ${CRITIC_SESSION} `, "m"));
		expect(third.scan.mates.map((m) => m.name).sort()).toEqual([
			"cretic",
			"scout",
		]);
		// a file that is gone leaves the cache with the next complete scan
		rmSync(critic);
		await scan();
		expect(cache.known()).not.toContain(CRITIC_SESSION);
		// without a cache `same` lines count for nothing
		expect(parseCrew(second.out).mates).toEqual([]);
	});

	it("a multibyte character cut at 8 KiB does not spoil the name (UTF-8 locale, GNU sed keeps the invalid tail)", async () => {
		const home = await teamHome();
		const project = join(home, ".claude", "projects", TEAM_PROJECT);
		const head = `{"agentName":"zed","teamName":"${TEAM_NAME}","pad":"`;
		// the lead byte of a two-byte character is the 8192nd byte of the file, its second byte is cut off
		const body = `${head}${"x".repeat(8191 - head.length)}\u00e9\u00e9\n`;
		writeFileSync(
			join(project, "88888888-8888-4888-8888-888888888888.jsonl"),
			body,
		);
		const r = spawnSync("/bin/sh", ["-c", CREW_SCRIPT, "neo-script", ...ARGS], {
			env: {
				PATH: process.env.PATH,
				HOME: home,
				LC_ALL: "C.UTF-8",
				LANG: "C.UTF-8",
			},
			encoding: "utf8",
		});
		const scan = parseCrew(r.stdout);
		expect(scan.mates.map((m) => m.name)).toContain("zed");
		expect(r.stdout).toMatch(
			/^mate 88888888-8888-4888-8888-888888888888 \d+ \d+ \d+ zed /m,
		);
	});

	it("refuses a hostile argument in the script itself", async () => {
		const home = await teamHome();
		for (const args of [
			["-w/../x", TEAM_SESSION, ""],
			["-w", "../../etc/passwd/xxxxxxxxxxxxxxxxxxxxxxx", ""],
			["-w", TEAM_SESSION, "../x", ""],
			["-w", TEAM_SESSION, ".hidden", ""],
			["-w", TEAM_SESSION, "a b", ""],
			["-w", TEAM_SESSION, "ÄBC", ""],
			["-w", TEAM_SESSION, "1".repeat(13), ""],
			["-w", TEAM_SESSION, "", "../x"],
			["-w", TEAM_SESSION, "", "a;b:1:2"],
			["-w", TEAM_SESSION, "", "ab:1:2 $(x)"],
			["-w", TEAM_SESSION, "", "a".repeat(2049)],
			["", TEAM_SESSION, ""],
			["-w", "short", ""],
		])
			expect(runSh(CREW_SCRIPT, args, home).code, args.join("|")).toBe(2);
	});

	it("crewArgs and scanCrew refuse a bad transcript path before anything runs and pass since and the known files", async () => {
		const run = vi.fn(async () => ({ code: 0, stdout: "end\n", stderr: "" }));
		const good = `.claude/projects/${TEAM_PROJECT}/${TEAM_SESSION}.jsonl`;
		expect(() => crewArgs(".claude/teams/x")).toThrow(/transcript/i);
		await expect(
			scanCrew(run, undefined, ".claude/teams/x"),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(run).not.toHaveBeenCalled();
		await scanCrew(run, "dev-box", good);
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({
				target: "dev-box",
				script: CREW_SCRIPT,
				args: [TEAM_PROJECT, TEAM_SESSION, "", ""],
				timeoutMs: 10_000,
			}),
		);
		const cache = new MateCache();
		cache.set(SCOUT_SESSION, { size: 5, mtime: 7, mate: null });
		expect(crewArgs(good, { since: 1_700_000_000.9, cache })).toEqual([
			TEAM_PROJECT,
			TEAM_SESSION,
			"1700000000",
			`${SCOUT_SESSION}:5:7`,
		]);
	});

	it("skips symlinked agent files, metas, team configs, teammate files and task folders", async () => {
		const home = await teamHome();
		const claude = join(home, ".claude");
		writeFileSync(
			join(home, "secret.json"),
			'{"name":"SECRET","subject":"SECRET"}',
		);
		const sub = join(
			claude,
			"projects",
			TEAM_PROJECT,
			TEAM_SESSION,
			"subagents",
		);
		rmSync(join(sub, `agent-${PLAIN_AGENT}.meta.json`));
		symlinkSync(
			join(home, "secret.json"),
			join(sub, `agent-${PLAIN_AGENT}.meta.json`),
		);
		rmSync(join(sub, `agent-${NESTED_AGENT}.jsonl`));
		symlinkSync(
			join(home, "secret.json"),
			join(sub, `agent-${NESTED_AGENT}.jsonl`),
		);
		rmSync(join(claude, "teams", TEAM_NAME, "config.json"));
		symlinkSync(
			join(home, "secret.json"),
			join(claude, "teams", TEAM_NAME, "config.json"),
		);
		rmSync(join(claude, "projects", TEAM_PROJECT, `${SCOUT_SESSION}.jsonl`));
		symlinkSync(
			join(home, "secret.json"),
			join(claude, "projects", TEAM_PROJECT, `${SCOUT_SESSION}.jsonl`),
		);
		const tasks = join(claude, "tasks", TEAM_NAME);
		for (const f of readdirSync(tasks)) rmSync(join(tasks, f));
		rmSync(tasks, { recursive: true });
		mkdirSync(join(home, "elsewhere"));
		writeFileSync(
			join(home, "elsewhere", "1.json"),
			'{"id":"1","subject":"SECRET"}',
		);
		symlinkSync(join(home, "elsewhere"), tasks);
		const out = runSh(CREW_SCRIPT, ARGS, home).stdout;
		expect(out).not.toContain("SECRET");
		const scan = parseCrew(out);
		expect(scan.agents.map((a) => a.agentId)).toEqual([PLAIN_AGENT]);
		expect(scan.agents[0]?.meta).toBeNull();
		expect(scan.team).toBeNull();
		// without a team config of this lead no teammate file is looked at
		expect(scan.mates).toEqual([]);
		expect(scan.tasks).toEqual([]);
		expect(scan.complete).toBe(true);
	});

	it("skips a symlinked teammate file, and refuses a symlinked projects folder, project folder, session folder or teams folder", async () => {
		const home = await teamHome();
		const claude = join(home, ".claude");
		writeFileSync(
			join(home, "secret.json"),
			'{"agentName":"SECRET","teamName":"SECRET"}',
		);
		const scout = join(
			claude,
			"projects",
			TEAM_PROJECT,
			`${SCOUT_SESSION}.jsonl`,
		);
		rmSync(scout);
		symlinkSync(join(home, "secret.json"), scout);
		const scan = parseCrew(runSh(CREW_SCRIPT, ARGS, home).stdout);
		expect(scan.mates.map((m) => m.name)).toEqual(["critic"]);
		for (const folder of [
			join(claude, "projects", TEAM_PROJECT, TEAM_SESSION, "subagents"),
			join(claude, "projects", TEAM_PROJECT, TEAM_SESSION),
			join(claude, "projects", TEAM_PROJECT),
			join(claude, "projects"),
			join(claude, "teams"),
		]) {
			const h = await teamHome();
			const target = folder.replace(home, h);
			const moved = `${target}-real`;
			(await import("node:fs")).renameSync(target, moved);
			symlinkSync(moved, target);
			const out = runSh(CREW_SCRIPT, ARGS, h).stdout;
			const found = parseCrew(out);
			expect(found.complete, folder).toBe(true);
			if (folder.endsWith("teams")) expect(found.team).toBeNull();
			else if (folder.endsWith("subagents") || folder.endsWith(TEAM_SESSION))
				expect(found.agents, folder).toEqual([]);
			else {
				expect(found.agents, folder).toEqual([]);
				expect(found.mates, folder).toEqual([]);
			}
		}
	});

	it("drops agent ids outside the allowlist and broken or cut JSON", () => {
		const scan = parseCrew(
			[
				"agent a;b 1 2",
				"agent ok1 1 2",
				"meta x {",
				"meta ok1 {",
				'meta ghost {"finished":true}',
				'meta ok1 {"finished":true}',
				"mate nonsense 1 2 scout team",
				'task {"id":"1","subject":"x"',
				"zzz unknown line",
				"end",
			].join("\n"),
		);
		expect(scan.agents).toEqual([
			{ agentId: "ok1", ino: "1", size: 2, meta: { finished: true } },
		]);
		expect(scan.mates).toEqual([]);
		expect(scan.complete).toBe(true);
		expect(() => parseCrew("\u0000\n\n\nagent")).not.toThrow();
		expect(parseCrew("agent ok1 1 2").complete).toBe(false);
	});

	it("an empty or zero start time fails closed: no teammate file is read, the rest still lists", async () => {
		const home = await teamHome();
		for (const since of ["", "0", "000"]) {
			const out = runSh(
				CREW_SCRIPT,
				[TEAM_PROJECT, TEAM_SESSION, since, ""],
				home,
			).stdout;
			expect(out).not.toMatch(/^(mate|same) /m);
			const scan = parseCrew(out);
			expect(scan.complete).toBe(true);
			expect(scan.team?.name).toBe(TEAM_NAME);
			expect(scan.agents.length).toBeGreaterThan(0);
		}
	});

	it("a team config that mentions the session id only somewhere else is not this session's team", async () => {
		const home = await teamHome();
		const config = join(home, ".claude", "teams", TEAM_NAME, "config.json");
		writeFileSync(
			config,
			JSON.stringify({
				name: TEAM_NAME,
				leadSessionId: "99999999-9999-4999-8999-999999999999",
				members: [{ name: "x", note: TEAM_SESSION }],
			}),
		);
		const out = runSh(CREW_SCRIPT, ARGS, home).stdout;
		expect(out).not.toMatch(/^team /m);
		expect(out).not.toMatch(/^(mate|same) /m);
	});

	it("the largest possible output stays under the runScript cap", async () => {
		const home = await teamHome();
		const claude = join(home, ".claude");
		const sub = join(
			claude,
			"projects",
			TEAM_PROJECT,
			TEAM_SESSION,
			"subagents",
		);
		const big = (extra: Record<string, unknown>, bytes: number) =>
			JSON.stringify({ ...extra, description: "d".repeat(bytes) });
		for (let i = 0; i < 70; i++) {
			const id = `a${String(i).padStart(16, "0")}`;
			writeFileSync(join(sub, `agent-${id}.jsonl`), "x\n");
			writeFileSync(
				join(sub, `agent-${id}.meta.json`),
				big({ toolUseId: `t${i}` }, 2048),
			);
		}
		writeFileSync(
			join(claude, "teams", TEAM_NAME, "config.json"),
			JSON.stringify({
				name: TEAM_NAME,
				leadSessionId: TEAM_SESSION,
				pad: "p".repeat(20_000),
			}),
		);
		const tasks = join(claude, "tasks", TEAM_NAME);
		for (let i = 10; i < 80; i++)
			writeFileSync(
				join(tasks, `${i}.json`),
				JSON.stringify({
					id: String(i),
					subject: "s",
					description: "d".repeat(2048),
				}),
			);
		for (let i = 0; i < 40; i++)
			writeFileSync(
				join(
					claude,
					"projects",
					TEAM_PROJECT,
					`66666666-6666-4666-8666-${String(i).padStart(12, "0")}.jsonl`,
				),
				`{"agentName":"m${i}","teamName":"${TEAM_NAME}"}\n`,
			);
		const out = runSh(CREW_SCRIPT, ARGS, home).stdout;
		expect(Buffer.byteLength(out)).toBeLessThan(256 * 1024);
		// the script's own output, which the parser's cuts would hide: 70 agents and 71 tasks exist, 40 teammate files
		expect(out.match(/^agent /gm)).toHaveLength(CREW_LIMITS.agents);
		expect(out.match(/^task /gm)).toHaveLength(CREW_LIMITS.tasks);
		expect(out.match(/^(mate|same) /gm)).toHaveLength(CREW_LIMITS.mates);
		const scan = parseCrew(out);
		expect(scan.agents).toHaveLength(CREW_LIMITS.agents);
		expect(
			scan.tasks.reduce((n, l) => n + l.items.length, 0),
		).toBeLessThanOrEqual(CREW_LIMITS.tasks);
		expect(scan.mates.length).toBeLessThanOrEqual(CREW_LIMITS.mates);
		expect(scan.complete).toBe(true);
	});
});

describe("the parsers", () => {
	it("keeps colours only from the palette and cuts long strings", () => {
		expect(parseAgentMeta({ color: "green;x" })?.color).toBeUndefined();
		expect(parseAgentMeta({ color: "green" })?.color).toBe("green");
		expect(
			parseAgentMeta({ description: "x".repeat(2000) })?.description,
		).toHaveLength(500);
		expect(parseAgentMeta({ model: "m".repeat(200) })?.model).toHaveLength(64);
		expect(parseAgentMeta({ parentAgentId: "../x", teamName: "../y" })).toEqual(
			{},
		);
		expect(parseAgentMeta("nope")).toBeNull();
		expect(
			parseTeamConfig({
				name: TEAM_NAME,
				members: [{ name: "a", color: "blue;x", tmuxPaneId: "leader" }],
			}),
		).toEqual({ name: TEAM_NAME, members: [{ name: "a" }] });
		expect(parseTeamConfig({ name: "../x", members: [] })).toBeNull();
		expect(
			parseTaskFile({
				id: "1",
				subject: "s".repeat(300),
				blockedBy: ["1", "../x"],
			}),
		).toMatchObject({ subject: "s".repeat(200), blockedBy: ["1"] });
		expect(parseTaskFile({ id: "a b", subject: "x" })).toBeNull();
		expect(parseTaskFile({ id: "1" })).toBeNull();
		expect(
			parseTaskFile({ id: 2, subject: "x", status: "weird" }),
		).toMatchObject({
			id: "2",
			status: "unknown",
		});
	});
});
