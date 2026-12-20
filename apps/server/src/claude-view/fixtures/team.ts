import { cp, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The home of an agent-team session as Claude Code 2.1.353 writes it (shapes measured in the dev target; every value
// is synthetic): the lead's transcript, two tmux teammates (each has its OWN session transcript in the project folder, no registry
// file, no subagents/ entry), a plain subagent and one it started itself, the implicit team `session-<first 8 of the lead's id>`
// with its config and inboxes, and the task list of that team. Lanes: the lead's `subagents/agent-*.jsonl` and the teammates'
// session files. The scratch folder of the lead is `/work/team`, its tmux session `neo-abcdefghij`.

export const TEAM_SESSION = "33333333-3333-4333-8333-333333333333";
export const SCOUT_SESSION = "44444444-4444-4444-8444-444444444444";
export const CRITIC_SESSION = "55555555-5555-4555-8555-555555555555";
export const TEAM_NAME = "session-33333333";
export const PLAIN_AGENT = "a11111111111111111";
export const NESTED_AGENT = "a22222222222222222";
export const TEAM_PROJECT = "-work-team";

const SOURCE = fileURLToPath(new URL("./team/.claude", import.meta.url));

/** Copies fixtures/team into a fresh temp dir (the HOME of a mock driver or a script run) and returns it. */
export async function teamHome(): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "neo-team-"));
	await cp(SOURCE, join(home, ".claude"), { recursive: true });
	return home;
}
