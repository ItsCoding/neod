import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseLine } from "../parse.js";
import {
	CRITIC_SESSION,
	NESTED_AGENT,
	PLAIN_AGENT,
	SCOUT_SESSION,
	TEAM_NAME,
	TEAM_PROJECT,
	TEAM_SESSION,
	teamHome,
} from "./team.js";

const lines = (path: string) =>
	readFileSync(path, "utf8").split("\n").filter(Boolean);

describe("the team fixture home", () => {
	it("the fixture home is consistent", async () => {
		const home = await teamHome();
		const project = join(home, ".claude/projects", TEAM_PROJECT);
		const sub = join(project, TEAM_SESSION, "subagents");
		const lead = lines(join(project, `${TEAM_SESSION}.jsonl`));
		const plain = lines(join(sub, `agent-${PLAIN_AGENT}.jsonl`));
		const agentCalls = (ls: string[]) =>
			ls.flatMap((l) => {
				const r = JSON.parse(l) as { message?: { content?: unknown } };
				const c = r.message?.content;
				return Array.isArray(c)
					? c.filter(
							(b: { type?: string; name?: string }) =>
								b.type === "tool_use" && b.name === "Agent",
						)
					: [];
			}) as { id: string }[];
		const leadCalls = agentCalls(lead).map((c) => c.id);
		const plainCalls = agentCalls(plain).map((c) => c.id);
		for (const [agent, calls] of [
			[PLAIN_AGENT, leadCalls],
			[NESTED_AGENT, plainCalls],
		] as const) {
			const meta = JSON.parse(
				readFileSync(join(sub, `agent-${agent}.meta.json`), "utf8"),
			);
			expect(calls, agent).toContain(meta.toolUseId);
		}
		// every line of every transcript parses
		for (const file of [
			join(project, `${TEAM_SESSION}.jsonl`),
			join(project, `${SCOUT_SESSION}.jsonl`),
			join(project, `${CRITIC_SESSION}.jsonl`),
			...readdirSync(sub)
				.filter((n) => n.endsWith(".jsonl"))
				.map((n) => join(sub, n)),
		])
			for (const line of lines(file)) {
				const parsed = parseLine(line);
				expect(parsed.skipped, `${file}: ${line.slice(0, 60)}`).toBeUndefined();
			}
		// the team: the config's lead is the lead session, panes are unique, every task owner is a member
		const config = JSON.parse(
			readFileSync(
				join(home, ".claude/teams", TEAM_NAME, "config.json"),
				"utf8",
			),
		);
		expect(config.leadSessionId).toBe(TEAM_SESSION);
		const panes = config.members.map(
			(m: { tmuxPaneId: string }) => m.tmuxPaneId,
		);
		expect(new Set(panes).size).toBe(panes.length);
		const names = config.members.map((m: { name: string }) => m.name);
		for (const f of readdirSync(join(home, ".claude/tasks", TEAM_NAME)).filter(
			(n) => /^\d+\.json$/.test(n),
		)) {
			const task = JSON.parse(
				readFileSync(join(home, ".claude/tasks", TEAM_NAME, f), "utf8"),
			);
			if (task.owner) expect(names).toContain(task.owner);
		}
		// a teammate's transcript names its agent and team early
		for (const session of [SCOUT_SESSION, CRITIC_SESSION]) {
			const head = readFileSync(
				join(project, `${session}.jsonl`),
				"utf8",
			).slice(0, 4096);
			expect(head).toMatch(/"agentName":"[a-z]+"/);
			expect(head).toContain(`"teamName":"${TEAM_NAME}"`);
		}
	});
});
