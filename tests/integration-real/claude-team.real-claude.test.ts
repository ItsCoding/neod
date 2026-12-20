import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	CREW_SCRIPT,
	MateCache,
	scanCrew,
} from "../../apps/server/src/claude-view/crew.js";
import { Follower } from "../../apps/server/src/claude-view/follower.js";
import { probeSession } from "../../apps/server/src/claude-view/probe.js";
import {
	CLAUDE_READ_SCRIPT,
	checkClaudeRead,
	claudeReadArgs,
	parseClaudeRead,
} from "../../packages/host/src/claude-read.js";
import { shapeReport } from "../support/claude-shapes.js";
import { assertThrowawayTmux } from "./claude-plugin-common.js";
import {
	asLoginUser,
	keys,
	listHomeDir,
	newId,
	prepareContainer,
	type RealClaude,
	readHomeFile,
	realRecords,
	realRegistry,
	saveScreen,
	screenOf,
	skipRealClaude,
	sleep,
	startRealClaude,
	stopRealClaude,
	tmuxAs,
} from "./claude-tmux-host.js";
import { root } from "./helpers.js";

// A real Claude Code (2.1.353 in the throw-away dev-target container), one agent-team run with the cheapest model and a prompt of a
// few lines: what it writes for subagents, teams and tasks, as STRUCTURE only (tests/support/claude-shapes.ts), into
// install/dev-target/.state/claude-shapes-team.txt (git-ignored). No token, no text of the conversation, no settings file content.
// Rules as in the other real-Claude files: only inside the container, tmux on neo's socket, `assertThrowawayTmux`.

/** The tools of the scenario, named explicitly: this build offers the task tools only on request (and the team tools only when its own switch is on). */
const TOOLS =
	"Agent,Bash,SendMessage,TaskCreate,TaskUpdate,TaskList,TaskGet,TeamCreate,TeamDelete";
const ALLOW = TOOLS.split(",").filter((t) => t !== "Bash");
export const SHAPES_FILE = join(
	root,
	"install/dev-target/.state/claude-shapes-team.txt",
);

export const TEAM_PROMPT =
	'Use the Agent tool with name "scout" to start one teammate that replies with the word ok by SendMessage to the team lead and then marks its task completed. Use TaskCreate to add two tasks, "say ok" and "say done", and assign "say ok" to scout with TaskUpdate. Separately, run one plain subagent with the Agent tool (subagent_type general-purpose, description "echo check") that runs the shell command `echo ok`. When scout has answered, mark "say done" completed with TaskUpdate and reply with the word done.';

/**
 * What a hook receives, as structure only (do a tmux teammate's own hook events carry its name?).
 * One logger for the events the crew tracker reads; it keeps the event name, the session id, the NAMES of the payload's keys and
 * whether the teammate, team and agent keys are there. No value of any other key is kept. The log lives in the scratch folder.
 */
const HOOK_EVENTS = [
	"PreToolUse",
	"PostToolUse",
	"UserPromptSubmit",
	"TeammateIdle",
	"TaskCompleted",
	"Stop",
];
const hookLogger = (scratch: string): Record<string, unknown> => {
	const command = `{ printf '%s ' "$(date +%s)"; jq -c '{ev:.hook_event_name,sid:.session_id,keys:keys,tn:(.teammate_name!=null),tm:(.team_name!=null),ai:(.agent_id!=null),at:(.agent_type!=null)}'; } >> ${scratch}/hooks.log`;
	return {
		hooks: Object.fromEntries(
			HOOK_EVENTS.map((name) => [
				name,
				[{ hooks: [{ type: "command", command }] }],
			]),
		),
	};
};

/** The structure-only lines about the hook log and the teammate transcripts' mtimes (all seconds on the container's clock). */
function hookReport(c: RealClaude, mateSessions: string[]): string {
	const raw = asLoginUser('cat "$1" 2>/dev/null', [
		`${c.scratch}/hooks.log`,
	]).stdout.toString("utf8");
	type Row = {
		at: number;
		ev: string;
		sid: string;
		keys: string[];
		tn: boolean;
		tm: boolean;
		ai: boolean;
		agentType: boolean;
	};
	const rows: Row[] = [];
	for (const line of raw.split("\n")) {
		const space = line.indexOf(" ");
		if (space < 0) continue;
		try {
			const j = JSON.parse(line.slice(space + 1)) as {
				ev: string;
				sid: string;
				keys: string[];
				tn: boolean;
				tm: boolean;
				ai: boolean;
				at: boolean;
			};
			rows.push({
				at: Number(line.slice(0, space)),
				ev: j.ev,
				sid: j.sid,
				keys: j.keys,
				tn: j.tn,
				tm: j.tm,
				ai: j.ai,
				agentType: j.at,
			});
		} catch {
			// a line that is not ours
		}
	}
	const out: string[] = [`hooks-total ${rows.length}`];
	const first = rows[0]?.at ?? 0;
	const group = new Map<string, Row[]>();
	for (const r of rows) {
		const who =
			r.sid === c.sessionId
				? "lead"
				: mateSessions.includes(r.sid)
					? "mate"
					: "other";
		const key = `${who} ${r.ev}`;
		group.set(key, [...(group.get(key) ?? []), r]);
	}
	for (const [key, list] of [...group].sort())
		out.push(
			`hooks ${key} n=${list.length} teammate_name=${list.some((r) => r.tn)} team_name=${list.some((r) => r.tm)} agent_id=${list.some((r) => r.ai)} agent_type=${list.some((r) => r.agentType)} keys=${[...new Set(list.flatMap((r) => r.keys))].sort().join(",")}`,
		);
	const idles = rows.filter((r) => r.ev === "TeammateIdle");
	out.push(`hooks-idle-at-rel ${idles.map((r) => r.at - first).join(",")}`);
	for (const id of mateSessions) {
		const project = c.transcript.split("/").slice(0, -1).join("/");
		const mt = Number(
			asLoginUser('stat -c %Y "$HOME/$1"', [`${project}/${id}.jsonl`])
				.stdout.toString("utf8")
				.trim(),
		);
		const own = rows.filter((r) => r.sid === id);
		out.push(
			`mate-transcript mtime-rel=${Number.isFinite(mt) ? mt - first : "?"} mtime-minus-last-idle=${Number.isFinite(mt) && idles.length > 0 ? mt - (idles.at(-1)?.at ?? 0) : "?"} own-session-events=${own.length} first-own-event-rel=${own[0] ? own[0].at - first : "?"} last-own-event-rel=${own.at(-1) ? (own.at(-1) as Row).at - first : "?"}`,
		);
	}
	return `${out.join("\n")}\n`;
}

let claude: RealClaude | undefined;
let before = { teams: [] as string[], tasks: [] as string[] };

/** What a name looks like, never the name: a UUID, a short word, or another shape. */
const classOf = (value: string): string =>
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
		? "uuid"
		: /^[A-Za-z0-9_-]+$/.test(value)
			? `word(${value.length}${/^[a-z0-9]+$/.test(value) ? ",lower" : ""})`
			: `other(${value.length})`;

async function until<T>(
	what: string,
	probe: () => T | undefined | false,
	ms: number,
	every = 2_000,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const value = probe();
		if (value) return value;
		if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
		await sleep(every);
	}
}

/**
 * The lead said the word "done" (a boolean; the text is not kept) and its transcript has not grown for 4 looks in a row. (The
 * registry's status is no sign: it stays busy while a tmux teammate sits in its pane.)
 */
let calm = 0;
let seen = -1;
function finished(c: RealClaude): boolean {
	const records = realRecords(c);
	const said = records.some((rec) => {
		if (rec.type !== "assistant") return false;
		const content = (rec.message as { content?: unknown } | undefined)?.content;
		return (
			Array.isArray(content) &&
			content.some(
				(b) =>
					(b as { type?: string; text?: string }).type === "text" &&
					/\bdone\b/i.test((b as { text?: string }).text ?? ""),
			)
		);
	});
	calm = said && records.length === seen ? calm + 1 : 0;
	seen = records.length;
	return calm >= 4;
}

describe.skipIf(skipRealClaude)(
	"a real agent-team session in the dev target",
	() => {
		beforeAll(async () => {
			prepareContainer();
			await assertThrowawayTmux();
			before = {
				teams: listHomeDir(".claude/teams"),
				tasks: listHomeDir(".claude/tasks"),
			};
		}, 10 * 60_000);

		afterAll(() => {
			if (claude) stopRealClaude(claude);
			const added = (now: string[], was: string[]) =>
				now.filter((n) => !was.includes(n));
			for (const name of added(listHomeDir(".claude/teams"), before.teams))
				asLoginUser('rm -rf "$HOME/.claude/teams/$1"', [name]);
			for (const name of added(listHomeDir(".claude/tasks"), before.tasks))
				asLoginUser('rm -rf "$HOME/.claude/tasks/$1"', [name]);
		});

		it("writes a structure-only shape report of the run", async () => {
			claude = await startRealClaude(newId(), {
				args: ["--tools", TOOLS, "--teammate-mode", "tmux"],
				env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" },
				allow: ALLOW,
				settings: hookLogger,
			});
			keys(claude.id, "-l", TEAM_PROMPT);
			await sleep(500);
			keys(claude.id, "Enter");
			const c = claude;
			try {
				await until("the run finished", () => finished(c), 360_000);
			} catch (error) {
				const file = saveScreen("team-timeout", screenOf(c.id));
				throw new Error(`${(error as Error).message} (screen: ${file})`);
			}

			const project = c.transcript.split("/").slice(0, -1).join("/");
			const session = c.sessionId;
			const files: { label: string; text: string; jsonl: boolean }[] = [];
			const add = (label: string, path: string, jsonl: boolean) => {
				const text = readHomeFile(path);
				if (text !== null) files.push({ label, text, jsonl });
			};
			const names: string[] = [];
			const mateSessions: string[] = [];
			add("main", c.transcript, true);
			for (const name of listHomeDir(`${project}/${session}/subagents`)) {
				names.push(
					`subagents-file ${name.replace(/[0-9a-f]{8,}/g, "<hex>").replace(/[0-9]+/g, "N")}`,
				);
				if (name.endsWith(".jsonl"))
					add("subagent", `${project}/${session}/subagents/${name}`, true);
				else if (name.endsWith(".meta.json"))
					add("meta", `${project}/${session}/subagents/${name}`, false);
			}
			for (const name of listHomeDir(project)) {
				if (
					!/^[0-9a-f-]{36}\.jsonl$/.test(name) ||
					`${project}/${name}` === c.transcript
				)
					continue;
				const text = readHomeFile(`${project}/${name}`) ?? "";
				if (/"agentName":"[A-Za-z0-9_-]+"/.test(text.slice(0, 8192))) {
					mateSessions.push(name.replace(/\.jsonl$/, ""));
					files.push({ label: "teammate", text, jsonl: true });
					names.push(
						`teammate-transcript agentName-at-byte<8192 teamName-in-head=${/"teamName":"[A-Za-z0-9_-]+"/.test(text.slice(0, 8192))}`,
					);
				}
			}
			for (const team of listHomeDir(".claude/teams")) {
				if (before.teams.includes(team)) continue;
				names.push(`team-dir ${classOf(team)}`);
				for (const f of listHomeDir(`.claude/teams/${team}`))
					names.push(`team-dir-entry ${f.replace(/[0-9]+/g, "N")}`);
				const cfg = JSON.parse(
					readHomeFile(`.claude/teams/${team}/config.json`) ?? "{}",
				) as {
					name?: string;
					leadAgentId?: string;
					leadSessionId?: string;
					members?: { name?: string; agentId?: string }[];
				};
				names.push(
					`team-name ${classOf(String(cfg.name ?? ""))} same-as-dir=${cfg.name === team}`,
					`team-leadAgentId ${classOf(String(cfg.leadAgentId ?? ""))}`,
					`team-leadSessionId-is-lead-session ${cfg.leadSessionId === session}`,
					...(cfg.members ?? []).map(
						(m) =>
							`team-member name=${classOf(String(m.name ?? ""))} agentId=${classOf(String(m.agentId ?? ""))}`,
					),
				);
				add("team-config", `.claude/teams/${team}/config.json`, false);
				for (const inbox of listHomeDir(`.claude/teams/${team}/inboxes`))
					add("inbox", `.claude/teams/${team}/inboxes/${inbox}`, false);
			}
			for (const list of listHomeDir(".claude/tasks")) {
				if (before.tasks.includes(list)) continue;
				names.push(`tasks-dir ${classOf(list)} is-session=${list === session}`);
				for (const name of listHomeDir(`.claude/tasks/${list}`)) {
					if (/^\.?[A-Za-z0-9_-]+\.json$/.test(name) && !name.startsWith("."))
						add("task", `.claude/tasks/${list}/${name}`, false);
					else names.push(`tasks/<list>/${name.replace(/[0-9]+/g, "N")}`);
				}
			}
			const registry = realRegistry(c);
			if (registry)
				files.push({
					label: "registry",
					text: JSON.stringify(registry),
					jsonl: false,
				});
			let report = shapeReport(files)
				.split("\n")
				.filter((l) => !/ rec:(attachment|api-request|call-started)/.test(l))
				.join("\n");
			report += `${[...new Set(names)].sort().join("\n")}\n`;
			// the registry's version string, exactly (a version, not account text)
			report += `registry-version-value ${String(registry?.version ?? "none").replace(/[^0-9A-Za-z.+_-]/g, "?")}\n`;
			report += `registry-files-json ${listHomeDir(".claude/sessions").filter((n) => n.endsWith(".json")).length} other-names ${[
				...new Set(
					listHomeDir(".claude/sessions")
						.filter((n) => !n.endsWith(".json"))
						.map((n) =>
							n.replace(/[0-9a-f]{16,}/g, "<hex>").replace(/[0-9]+/g, "N"),
						),
				),
			].join(",")}\n`;
			// panes of the tmux session: ids and booleans only; tmux wants the colon in `-t =neo-<id>:`
			const listing = (target: string) => {
				const r = tmuxAs(
					"list-panes",
					"-s",
					"-t",
					target,
					"-F",
					"#{pane_id} active=#{pane_active} pid=#{pane_pid}",
				);
				return `${r.status} ${r.out.trim().replace(/\n/g, " | ")}`;
			};
			const named = () =>
				tmuxAs(
					"display-message",
					"-p",
					"-t",
					`=neo-${c.id}:`,
					"#{pane_id} #{pane_pid}",
				).out.trim();
			report += `panes-colon ${listing(`=neo-${c.id}:`)}\n`;
			report += `panes-nocolon ${listing(`=neo-${c.id}`)}\n`;
			report += `display-message-before ${named()}\n`;
			const mate = tmuxAs(
				"list-panes",
				"-s",
				"-t",
				`=neo-${c.id}:`,
				"-F",
				"#{pane_id}",
			)
				.out.split("\n")
				.map((x) => x.trim())
				.filter((x) => /^%\d+$/.test(x))
				.find((x) => x !== named().split(" ")[0]);
			if (mate) {
				tmuxAs("select-pane", "-t", `${mate}`);
				report += `after-select-pane ${mate} ${listing(`=neo-${c.id}:`)}\n`;
				report += `display-message-after ${named()}\n`;
			}
			report += hookReport(c, mateSessions);
			mkdirSync(dirname(SHAPES_FILE), { recursive: true });
			writeFileSync(SHAPES_FILE, report);
			expect(
				report.split("\n").every((line) => line.length <= 300),
				"no line longer than 300 characters",
			).toBe(true);
			const subs = listHomeDir(`${project}/${session}/subagents`);
			expect(
				subs.some((n) => /^agent-.+\.jsonl$/.test(n)),
				"subagents/ has an agent transcript",
			).toBe(true);
			const metaName = subs.find((n) => n.endsWith(".meta.json"));
			const meta = metaName
				? JSON.parse(
						readHomeFile(`${project}/${session}/subagents/${metaName}`) ?? "{}",
					)
				: null;
			expect(typeof meta?.toolUseId, "a meta with a string toolUseId").toBe(
				"string",
			);
		}, 480_000);

		it("the chat view reads the real agent team (follower over the container's scripts)", async () => {
			const c = claude;
			if (!c) throw new Error("the first test did not start Claude");
			// the fixed scripts of the server, run as the login user in the container: the same programs the ssh would run
			const crewOutputs: string[] = [];
			const runScript = async (o: { script: string; args?: string[] }) => {
				const r = asLoginUser(o.script, o.args ?? []);
				const stdout = r.stdout.toString("utf8");
				if (o.script === CREW_SCRIPT) crewOutputs.push(stdout);
				return { code: r.code, stdout, stderr: "" };
			};
			const mates = new MateCache();
			const follower = new Follower({
				probe: (prefer) =>
					probeSession(runScript as never, undefined, c.id, prefer),
				scan: (transcript, hint) =>
					scanCrew(runScript as never, undefined, transcript, {
						since: hint.since,
						cache: mates,
					}),
				async read(options) {
					checkClaudeRead(options);
					const r = asLoginUser(CLAUDE_READ_SCRIPT, claudeReadArgs(options));
					return parseClaudeRead(r.code, r.stdout);
				},
			});
			await follower.start();
			expect(follower.sessionId, "follows the lead's session").toBe(
				c.sessionId,
			);

			// the owner (or Claude Code) focuses a teammate's pane: the chat stays with the lead (D7)
			const panes = tmuxAs(
				"list-panes",
				"-s",
				"-t",
				`=neo-${c.id}:`,
				"-F",
				"#{pane_id}",
			)
				.out.split("\n")
				.map((x) => x.trim())
				.filter((x) => /^%\d+$/.test(x));
			expect(
				panes.length,
				"the teammate has its own pane",
			).toBeGreaterThanOrEqual(2);
			const lead = follower.paneId;
			const mate = panes.find((p) => p !== lead);
			expect(mate).toBeTruthy();
			tmuxAs("select-pane", "-t", `${mate}`);
			await follower.probeOnce();
			expect(follower.sessionId, "still the lead after select-pane").toBe(
				c.sessionId,
			);
			expect(follower.paneId).toBe(lead);

			await follower.scanOnce();
			// the second look does not read the teammate's transcript again: the script answers `same` for it (GNU sed, dash, the real files)
			await follower.scanOnce();
			expect(crewOutputs.at(0), "the first scan read the teammates").toMatch(
				/^mate [0-9a-f-]{36} \d+ \d+ \d+ [A-Za-z0-9_-]+ [A-Za-z0-9_-]+$/m,
			);
			expect(
				crewOutputs.at(-1),
				"the next scan found them in the cache",
			).toMatch(/^same [0-9a-f-]{36} \d+ \d+ \d+$/m);
			expect(crewOutputs.at(-1)).not.toMatch(/^mate /m);
			const snapshot = follower.snapshot();
			const members = snapshot.crew.team?.members ?? [];
			expect(
				members.map((m) => m.name),
				"scout is in the team",
			).toContain("scout");
			const scout = members.find((m) => m.name === "scout");
			expect(scout?.lane, "scout has a lane").toMatch(/^[0-9a-f-]{36}$/);
			// the task files are deleted once every task is completed: either they are gone or they hold the prompt's two subjects
			const subjects = snapshot.crew.tasks.map((t) => t.subject);
			if (subjects.length > 0)
				expect(subjects).toEqual(
					expect.arrayContaining(["say ok", "say done"]),
				);
			const calls = snapshot.items.filter((i) => i.kind === "tool-call");
			expect(
				calls.filter((i) => i.name === "TaskCreate").length,
				"the thread has the TaskCreate cards",
			).toBeGreaterThanOrEqual(2);
			expect(
				snapshot.items.some(
					(i) =>
						(i.kind === "user-message" && i.origin === "teammate") ||
						(i.kind === "tool-call" && i.name === "SendMessage"),
				),
				"a teammate message or a SendMessage card",
			).toBe(true);

			const lane = await follower.openLane(c.sessionId, scout?.lane as string);
			expect(
				lane.snapshot().items.length,
				"scout's lane is not empty",
			).toBeGreaterThan(0);

			// the plain subagent: its Agent card is linked to its transcript, which opens as a lane
			const plain = calls.find(
				(i) =>
					i.name === "Agent" &&
					(i.input as { description?: string } | undefined)?.description ===
						"echo check",
			);
			const agentId = (plain as { agentId?: string } | undefined)?.agentId;
			expect(agentId, "the plain agent's card has an agentId").toBeTruthy();
			const plainLane = await follower.openLane(c.sessionId, agentId as string);
			expect(
				plainLane.snapshot().items.length,
				"the plain agent's lane is not empty",
			).toBeGreaterThan(0);
			follower.closeLanes("watch-closed");
		}, 480_000);

		it("the crew script reads a teammate name that sits at the 8 KiB cut with a multibyte character split (the container's dash and GNU sed)", () => {
			const c = claude;
			if (!c) throw new Error("the first test did not start Claude");
			const project = c.transcript.split("/").slice(0, -1).join("/");
			const id = "99999999-9999-4999-8999-999999999999";
			const file = `${project}/${id}.jsonl`;
			const team = (listHomeDir(".claude/teams").filter(
				(n) => !before.teams.includes(n),
			)[0] ?? "") as string;
			expect(team, "the run left a team").not.toBe("");
			const head = `{"agentName":"zed","teamName":"${team}","pad":"`;
			const body = `${head}${"x".repeat(8191 - head.length)}\u00e9\u00e9\n`;
			const written = asLoginUser(
				'mkdir -p "$HOME/$1" && cat > "$HOME/$2"',
				[project, file],
				Buffer.from(body, "utf8"),
			);
			expect(written.code).toBe(0);
			try {
				const [proj = "", sess = ""] = [
					project.split("/").at(-1) ?? "",
					c.sessionId,
				];
				const run = (script: string) =>
					asLoginUser(script, [proj, sess, "1", ""]).stdout.toString("utf8");
				const fixed = run(CREW_SCRIPT);
				expect(fixed).toMatch(
					new RegExp(`^mate ${id} \\d+ \\d+ \\d+ zed ${team}$`, "m"),
				);
				// the script as it was before the fix: this shows what the locale did (kept as a structure-only line, not asserted)
				const unfixed = run(
					CREW_SCRIPT.replace(
						"LC_ALL=C; export LC_ALL\n",
						"LC_ALL=C.UTF-8; export LC_ALL\n",
					),
				);
				const line = unfixed
					.split("\n")
					.find((l) => l.startsWith(`mate ${id} `));
				appendFileSync(
					SHAPES_FILE,
					`utf8-locale-name-at-cut ${line ? line.replace(/[^\x20-\x7e]/g, "?").replace(team, "<team>") : "no mate line"}\n`,
				);
			} finally {
				asLoginUser('rm -f "$HOME/$1"', [file]);
			}
		}, 60_000);
	},
);
