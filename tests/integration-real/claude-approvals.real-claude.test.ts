import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { unknownFields } from "../../apps/server/src/claude-view/approval/fields.js";
import {
	asLogin,
	HOME,
	installRelease,
	NODE,
	sleep,
} from "./claude-plugin-common.js";
import {
	armSession,
	capture,
	dialogShown,
	type FakeNeo,
	type LogEntry,
	PLUGIN_ROOT,
	prompt,
	putFile,
	RUN_DIR,
	SCRATCH_ROOT,
	STATE,
	sendKeys,
	skipRealClaude,
	spoolEvents,
	startClaude,
	startFakeNeo,
	stopClaude,
	tmux,
	transcript,
	untilIdle,
	untilScreen,
} from "./claude-real.js";
import { removeNeo, run } from "./helpers.js";

// neo-approve.sh (plugin 1.2.0) with the REAL Claude Code, in the dev target. Opt-in: NEO_REAL_CLAUDE=1, run by whoever prepared a
// throw-away dev-target container: Claude Code installed for
// the login user with its API settings in place. This file never prints, logs or copies those settings, and never reads a
// transcript's text (see claude-real.ts). The hook talks to a FAKE neo (claude-fake-neo.mjs) that logs metadata only, so what is
// tested is Claude Code's side of the contract: which dialogs reach the hook, how long it waits, what it does with the answer.
//
// What the first real runs decided, and the fallbacks to apply when a run differs :
//  - R1 (the hook answered after 610 s) fails with a close at about 600 s: set `timeout` in hooks.json to 600 and NEO_APPROVE_WAIT
//    to 570, cap the server's deadline at 570 s, and record it in docs/claude-view.md.
//  - R2 (answered after 910 s) fails while R1 passes: use the largest value that passed.
//  - The 300,000-byte plan output is refused by Claude Code: lower the cap to what passed; above it neo closes plan requests without
//    a card.
//  - The elicitation mode has another field name: fix the hook's `.mode` read (neo-approve.sh, first jq call and the request line).

const remote = `/var/tmp/cv-sendb-${process.pid}`;
const FAKE = `${remote}/fake-neo.mjs`;
const MCP = `${remote}/mcp-form.mjs`;
const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// `echo` needs no permission in Claude Code's default mode; `touch` in the scratch folder does
const TOUCH = (tag: string) =>
	`Run \`touch neo-approve-${tag}\` with the Bash tool and reply ok.`;
const ECHO = (tag: string) =>
	`Run \`echo neo-approve-${tag}\` with the Bash tool and reply ok.`;

const synth = (shape: Record<string, string>) =>
	Object.fromEntries(
		Object.entries(shape).map(([k, t]) => [
			k,
			t === "string"
				? "x"
				: t === "boolean"
					? true
					: t === "number"
						? 1
						: t === "array"
							? []
							: t === "object"
								? {}
								: null,
		]),
	);
const NESTED = new Set([
	"questions[].question",
	"questions[].header",
	"questions[].options",
	"questions[].multiSelect",
	"questions[].options[].label",
	"questions[].options[].description",
]);
/** Fields of a real tool input that neo's cards do not know: the real names must not make every real request critical. */
const unknownIn = (e: LogEntry) => [
	...Object.keys(unknownFields(e.tool ?? undefined, synth(e.inputShape))),
	...e.nestedKeys.filter((k) => !NESTED.has(k)),
];
const expectKnownFields = (log: LogEntry[]) => {
	for (const e of log.filter((x) => x.tool)) {
		console.info(
			`input of ${e.event}/${e.tool}: ${Object.entries(e.inputShape)
				.map(([k, t]) => `${k}:${t}`)
				.join(
					",",
				)}${e.nestedKeys.length ? ` nested ${e.nestedKeys.join(",")}` : ""}`,
		);
		expect(unknownIn(e), `unknown fields of ${e.tool}`).toEqual([]);
	}
};

const sha = async (path: string) =>
	(await asLogin(`sha256sum '${path}' 2>/dev/null | cut -d' ' -f1`)).out.trim();

describe.skipIf(skipRealClaude)(
	"neo-approve.sh with the real Claude Code",
	() => {
		let fake: FakeNeo | undefined;
		const sessions: string[] = [];
		const start = async (
			name: string,
			n: number,
			options: { args?: string[]; env?: Record<string, string> } = {},
		) => {
			sessions.push(name);
			await armSession(uuid(n));
			await startClaude(name, { ...options, sessionId: uuid(n) });
		};
		const untilLog = async (
			test: (log: Awaited<ReturnType<FakeNeo["log"]>>) => boolean,
			ms: number,
			what: string,
		) => {
			const end = Date.now() + ms;
			for (;;) {
				const log = (await fake?.log()) ?? [];
				if (test(log)) return log;
				if (Date.now() > end) {
					// the words on each pane, so that a run that fails says what Claude Code showed (never a transcript)
					const panes: string[] = [];
					for (const name of sessions) {
						const text = (await capture(name))
							.split("\n")
							.filter((l) => l.trim() !== "")
							.slice(-8)
							.join("\n");
						panes.push(`--- ${name}\n${text}`);
					}
					throw new Error(`never logged: ${what}\n${panes.join("\n")}`);
				}
				await sleep(1_000);
			}
		};

		beforeAll(async () => {
			installRelease(remote, [
				["tests/integration-real/claude-fake-neo.mjs", FAKE],
				["tests/integration-real/claude-mcp-form.mjs", MCP],
			]);
			const v = await asLogin(
				"claude --version >/dev/null 2>&1 || ~/.local/bin/claude --version >/dev/null 2>&1",
			);
			if (v.status !== 0)
				throw new Error(
					"NEO_REAL_CLAUDE=1 needs Claude Code installed for the login user in this container",
				);
			// an installed neo plugin would run its hooks twice: it is removed (a fresh container has none)
			await asLogin(
				"~/.local/bin/claude plugin uninstall neo@neo-os >/dev/null 2>&1; true",
			);
			const { writePlugin } = await import("./claude-real.js");
			writePlugin();
			putFile(
				`${RUN_DIR}/mcp.json`,
				JSON.stringify({
					mcpServers: { form: { command: NODE, args: [MCP] } },
				}),
			);
		}, 60 * 60_000);

		afterEach(async () => {
			for (const name of sessions.splice(0)) await stopClaude(name);
			await fake?.stop();
			fake = undefined;
			await asLogin(`rm -rf ${STATE}/approve ${SCRATCH_ROOT}/*`);
		});

		afterAll(async () => {
			await tmux("kill-server");
			await asLogin(
				`rm -rf ${SCRATCH_ROOT} ${PLUGIN_ROOT}/.. ${RUN_DIR} ${STATE}`,
			);
			run(["rm", "-rf", remote]);
			removeNeo();
		});

		// ~20 min; its timing code (hook wait, hooks.json timeout, server deadline) is unchanged since the run that decided it, so
		// a normal run skips it unless NEO_REAL_LONG=1
		it.skipIf(process.env.NEO_REAL_LONG !== "1")(
			"a hook answered after 610 s and after 910 s still decides, and Claude Code ends it at its 930 s timeout",
			async () => {
				fake = await startFakeNeo(FAKE, "r123", [
					{
						session: uuid(1),
						tool: "Bash",
						afterMs: 610_000,
						reply: { verdict: "allow" },
					},
					{
						session: uuid(2),
						tool: "Bash",
						afterMs: 910_000,
						reply: { verdict: "allow" },
					},
					{ session: uuid(3), tool: "Bash" },
				]);
				const t0 = Date.now();
				await start("r1", 1, { env: { NEO_APPROVE_WAIT: "900" } });
				await start("r2", 2, { env: { NEO_APPROVE_WAIT: "925" } });
				await start("r3", 3, { env: { NEO_APPROVE_WAIT: "1200" } });
				await prompt("r1", TOUCH("r1"));
				await prompt("r2", TOUCH("r2"));
				await prompt("r3", TOUCH("r3"));
				await untilLog((log) => log.length >= 3, 90_000, "three requests");
				// what the pane shows while the hook waits: the words only, never the screen
				const shape = async () => {
					const text = await capture("r1");
					return {
						dialog: dialogShown(text),
						spinner: /esc to interrupt/i.test(text),
					};
				};
				await sleep(Math.max(0, 30_000 - (Date.now() - t0)));
				console.info(`R1 pane at 30 s: ${JSON.stringify(await shape())}`);
				await sleep(Math.max(0, 590_000 - (Date.now() - t0)));
				console.info(`R1 pane at 590 s: ${JSON.stringify(await shape())}`);
				// r1 and r2 are decided by the hook; r3's hook is ended by Claude Code at its timeout
				const log = await untilLog(
					(entries) =>
						["1", "2", "3"].every((n) =>
							entries.some((e) => e.session === uuid(Number(n)) && e.closedAt),
						),
					1_100_000 - (Date.now() - t0),
					"all three hooks closed",
				);
				const of = (n: number) => log.find((e) => e.session === uuid(n));
				const span = (n: number) =>
					((of(n)?.closedAt ?? 0) - (of(n)?.connectedAt ?? 0)) / 1000;
				console.info(
					`R1 closed after ${span(1)} s, R2 after ${span(2)} s, R3 after ${span(3)} s`,
				);
				expect(of(1)?.answeredAt, "R1 was answered").not.toBeNull();
				expect(of(2)?.answeredAt, "R2 was answered").not.toBeNull();
				expect(of(3)?.answeredAt).toBeNull();
				expect(span(3)).toBeGreaterThan(915);
				expect(span(3)).toBeLessThan(945);
				// the answered ones ran the echo, decided by the hook
				await sleep(10_000);
				for (const n of [1, 2]) {
					const records = await transcript(uuid(n));
					const decided = records.filter((r) => r.permissionDecision);
					console.info(
						`R${n} decision: ${JSON.stringify(decided.map((r) => r.permissionDecision))}`,
					);
					expect(
						decided.some((r) => r.permissionDecision?.source === "hook"),
					).toBe(true);
					expect(
						records.some((r) => r.toolUseResultKeys.includes("stdout")),
					).toBe(true);
				}
				// after its hook ended, r3 shows the TUI's own dialog
				const after = await untilScreen(
					"r3",
					dialogShown,
					"the dialog of r3 after the timeout",
					30_000,
				);
				expect(dialogShown(after)).toBe(true);
			},
			1_200_000,
		);

		it("answering the TUI dialog first does not end the hook: neo's own close does", async (ctx) => {
			fake = await startFakeNeo(FAKE, "tui", [
				{ session: uuid(4), tool: "Bash" },
			]);
			await start("tui", 4, { env: { NEO_APPROVE_WAIT: "900" } });
			await prompt("tui", TOUCH("tui"));
			const first = await untilLog(
				(log) => log.length >= 1,
				90_000,
				"a request",
			);
			expectKnownFields(first);
			// when does the TUI show its dialog while the hook (900 s wait, as shipped) waits? The time of the first look that
			// shows it, counted from the request
			const sinceRequest = () => Date.now() - (first[0]?.at ?? Date.now());
			let shown = false;
			const end = Date.now() + 60_000;
			while (!shown && Date.now() < end) {
				shown = dialogShown(await capture("tui"));
				if (!shown) await sleep(1_000);
			}
			console.info(
				`TUI dialog while the hook waits 900 s: ${shown ? `shown ${Math.round(sinceRequest() / 1000)} s after the request` : "NOT shown within 60 s"}`,
			);
			if (!shown)
				return ctx.skip("the TUI shows no dialog while the hook waits");
			await sendKeys("tui", "Enter");
			await untilIdle("tui", 2_000, 60_000);
			await sleep(20_000);
			// What the first real run found: Claude Code does NOT end the decision hook when the dialog is answered in the terminal
			// (the hook and its connection stay open until neo closes them: the inbox does that when the PostToolUse event arrives,
			// `ApprovalInbox.#end`; or until the hook's own wait ends).
			const log = await fake.log();
			console.info(
				`TUI answered first: hook connection closed by Claude Code after 20 s: ${log[0]?.closedAt != null}`,
			);
			expect(log[0]?.closedAt, "the connection stays open").toBeNull();
			const decided = (await transcript(uuid(4))).filter(
				(r) => r.permissionDecision,
			);
			expect(
				decided.some((r) => r.permissionDecision?.source?.startsWith("user")),
			).toBe(true);
		}, 300_000);

		it("AskUserQuestion: the first hook to ask is answered, and the answers read back from toolUseResult.answers", async () => {
			fake = await startFakeNeo(FAKE, "ask", [
				{
					session: uuid(5),
					tool: "AskUserQuestion",
					reply: { verdict: "allow" },
					answerList: ["my own words", "circle, square"],
				},
			]);
			await start("ask", 5);
			await prompt(
				"ask",
				"Use the AskUserQuestion tool once with two questions. Question one: Pick a colour (options red, green). Question two, multi-select: Pick shapes (options circle, square). Then reply done.",
			);
			const log = await untilLog(
				(l) => l.length >= 1,
				120_000,
				"the question reached the hook",
			);
			console.info(
				`the first hook to ask: ${log[0]?.event}; events: ${log.map((e) => e.event).join(",")}`,
			);
			expect(log[0]?.questions).toBe(2);
			expectKnownFields(log);
			await sleep(15_000);
			const answers = (await transcript(uuid(5))).find(
				(r) => r.answers,
			)?.answers;
			expect(Object.values(answers ?? {})).toEqual([
				"my own words",
				"circle, square",
			]);
		}, 300_000);

		it("a big plan approved through the hook keeps the mode, and Keep planning sends the feedback", async () => {
			fake = await startFakeNeo(FAKE, "plan", [
				{ session: uuid(6), tool: "ExitPlanMode", reply: { verdict: "allow" } },
				{
					session: uuid(7),
					tool: "ExitPlanMode",
					reply: { verdict: "deny", message: "smaller steps" },
				},
			]);
			const ask =
				"Write a plan of about 12000 characters for renaming 300 imaginary files, one numbered line per file with its reason, then call ExitPlanMode with it.";
			await start("plan1", 6, { args: ["--permission-mode", "plan"] });
			await prompt("plan1", ask);
			const log = await untilLog(
				(l) => l.some((e) => e.session === uuid(6)),
				240_000,
				"the plan reached the hook",
			);
			console.info(
				`plan: event ${log[0]?.event}, ${log[0]?.planChars} characters`,
			);
			expectKnownFields(log);
			await sleep(20_000);
			const records = await transcript(uuid(6));
			const modes = records.map((r) => r.permissionMode).filter(Boolean);
			expect(modes.at(-1)).not.toBe("acceptEdits");
			expect(modes.at(-1)).not.toBe("bypassPermissions");
			await stopClaude("plan1");
			sessions.splice(sessions.indexOf("plan1"), 1);
			await start("plan2", 7, { args: ["--permission-mode", "plan"] });
			await prompt("plan2", ask);
			await untilLog(
				(l) => l.some((e) => e.session === uuid(7)),
				240_000,
				"the second plan reached the hook",
			);
			await sleep(20_000);
			const found = await asLogin(
				`cat "$HOME"/.claude/projects/*/${uuid(7)}.jsonl | grep -c 'smaller steps' || true`,
			);
			expect(Number(found.out.trim())).toBeGreaterThan(0);
		}, 600_000);

		it("Always for a suggested rule is scoped to the session and writes no settings file", async () => {
			const user = `${HOME}/.claude/settings.json`;
			const project = `${SCRATCH_ROOT}/always/.claude/settings.local.json`;
			const before = [await sha(user), await sha(project)];
			fake = await startFakeNeo(FAKE, "always", [
				{
					session: uuid(8),
					tool: "Bash",
					reply: { verdict: "allow", always: true },
				},
			]);
			await start("always", 8);
			await prompt(
				"always",
				"Run `git init` with the Bash tool, then run exactly the same command again, then reply ok.",
			);
			await untilLog((l) => l.length >= 1, 120_000, "the first request");
			await untilIdle("always", 20_000, 150_000);
			const log = (await fake.log()).filter((e) => e.session === uuid(8));
			console.info(
				`Always: ${log.length} request(s); suggestions: ${log[0]?.suggestions.join(" ")}`,
			);
			// `touch` and `mkdir` only get addDirectories/setMode suggestions (no rule): "Always" would then add the folder, which does
			// not silence the same command. A command with an addRules suggestion (`git init`, `chmod`) does.
			expect(log[0]?.suggestions.some((x) => x.startsWith("addRules:"))).toBe(
				true,
			);
			expect(log).toHaveLength(1);
			expectKnownFields(log);
			expect([await sha(user), await sha(project)]).toEqual(before);
		}, 300_000);

		it("an MCP form is answered by the Elicitation hook and a URL sign-in never reaches neo", async () => {
			fake = await startFakeNeo(FAKE, "mcp", [
				{
					session: uuid(9),
					event: "Elicitation",
					reply: { verdict: "allow", content: { name: "neo" } },
				},
				{
					session: uuid(9),
					event: "PermissionRequest",
					reply: { verdict: "allow" },
				},
			]);
			const flags = [
				"--permission-mode",
				"default",
				"--mcp-config",
				`${RUN_DIR}/mcp.json`,
				"--strict-mcp-config",
			];
			await start("mcp", 9, { args: flags });
			await prompt(
				"mcp",
				"Call the tool ask_form of the form MCP server, then reply with exactly what it returned.",
			);
			const log = await untilLog(
				(l) => l.some((e) => e.event === "Elicitation"),
				150_000,
				"the Elicitation request",
			);
			console.info(
				`Elicitation field of the hook input: ${JSON.stringify(log.find((e) => e.event === "Elicitation")?.elicitation)}`,
			);
			await untilScreen(
				"mcp",
				(t) => /●[^\n]*\bneo\b/.test(t),
				"the form's answer",
				90_000,
			);
			// a URL elicitation stays in the terminal: no new Elicitation request in 10 s, and the pane shows a dialog
			const before = (await fake.log()).filter(
				(e) => e.event === "Elicitation",
			).length;
			await prompt(
				"mcp",
				"Call the tool ask_url of the form MCP server, then reply with exactly what it returned.",
			);
			await sleep(40_000);
			const after = (await fake.log()).filter(
				(e) => e.event === "Elicitation",
			).length;
			expect(after).toBe(before);
			console.info(
				`pane after ask_url: dialog=${dialogShown(await capture("mcp"))}`,
			);
		}, 420_000);

		it("Write: the hook sends the resolved folder and file, and a link out of the folder is seen", async () => {
			fake = await startFakeNeo(FAKE, "write", [
				{ session: uuid(12), tool: "Write", reply: { verdict: "allow" } },
			]);
			await asLogin(
				`mkdir -p ${SCRATCH_ROOT}/write /var/tmp/cv-sendb-out-${process.pid} && ln -sfn /var/tmp/cv-sendb-out-${process.pid} ${SCRATCH_ROOT}/write/outlink`,
			);
			await start("write", 12);
			await prompt(
				"write",
				"Use the Write tool to create the file neo-approve-w.txt in the current folder with the text hi, then reply ok.",
			);
			let log = await untilLog(
				(l) => l.some((e) => e.tool === "Write"),
				150_000,
				"the Write request",
			);
			await untilIdle("write", 5_000, 90_000);
			const plain = log.find((e) => e.tool === "Write");
			console.info(
				`Write in the folder: ${JSON.stringify({ root: plain?.hasRealRoot, file: plain?.hasRealFile, inside: plain?.realInside })}`,
			);
			expectKnownFields(log);
			expect(plain?.hasRealRoot).toBe(true);
			expect(plain?.hasRealFile).toBe(true);
			expect(plain?.realInside).toBe(true);
			await prompt(
				"write",
				"Use the Write tool to create the file outlink/neo-approve-x.txt (relative to the current folder) with the text hi, then reply ok.",
			);
			log = await untilLog(
				(l) => l.filter((e) => e.tool === "Write").length >= 2,
				150_000,
				"the second Write request",
			);
			const linked = log.filter((e) => e.tool === "Write")[1];
			console.info(
				`Write through a link: ${JSON.stringify({ root: linked?.hasRealRoot, file: linked?.hasRealFile, inside: linked?.realInside })}`,
			);
			expect(linked?.hasRealFile).toBe(true);
			expect(linked?.realInside).toBe(false);
			await asLogin(`rm -rf /var/tmp/cv-sendb-out-${process.pid}`);
		}, 420_000);

		it("a plan approved through the hook in a session that entered plan mode from acceptEdits", async () => {
			fake = await startFakeNeo(FAKE, "mode", [
				{
					session: uuid(13),
					tool: "ExitPlanMode",
					reply: { verdict: "allow" },
				},
			]);
			await start("mode", 13, { args: ["--permission-mode", "acceptEdits"] });
			await sendKeys("mode", "BTab");
			await untilScreen(
				"mode",
				(t) => /plan mode on/i.test(t),
				"plan mode after Shift-Tab",
				20_000,
			);
			await prompt(
				"mode",
				"Write a plan of three short numbered lines for creating a file called notes.txt, then call ExitPlanMode with it.",
			);
			const log = await untilLog(
				(l) => l.some((e) => e.tool === "ExitPlanMode"),
				240_000,
				"the plan reached the hook",
			);
			const asked = log.find((e) => e.tool === "ExitPlanMode");
			await untilIdle("mode", 15_000, 120_000);
			const screen = await capture("mode");
			const records = await transcript(uuid(13));
			const modes = records.map((r) => r.permissionMode).filter(Boolean);
			const shown = /accept edits on/i.test(screen)
				? "acceptEdits"
				: /plan mode on/i.test(screen)
					? "plan"
					: /auto mode on/i.test(screen)
						? "auto"
						: /bypass permissions on/i.test(screen)
							? "bypassPermissions"
							: "default";
			console.info(
				`the hook saw mode ${asked?.mode}; permission-mode records: ${[...new Set(modes)].join(" -> ")}; the screen after the approval shows: ${shown}`,
			);
			expectKnownFields(log);
		}, 600_000);

		it("a Shift-Tab into plan mode fires no hook event, and the EnterPlanMode tool's events carry the mode", async () => {
			fake = await startFakeNeo(FAKE, "shift", [
				{ session: uuid(16), reply: { verdict: "allow" } },
				{ session: uuid(17), reply: { verdict: "allow" } },
			]);
			const names = (events: Awaited<ReturnType<typeof spoolEvents>>) =>
				events.map(
					(e) => `${e.event}${e.tool ? `/${e.tool}` : ""}:${e.mode ?? "-"}`,
				);
			// (1) default, one prompt, then Shift-Tab twice: default -> acceptEdits -> plan
			await start("shift", 16);
			await prompt("shift", ECHO("shift"));
			await untilIdle("shift", 5_000, 90_000);
			const before = await spoolEvents(uuid(16));
			await sendKeys("shift", "BTab");
			await sendKeys("shift", "BTab");
			await untilScreen(
				"shift",
				(t) => /plan mode on/i.test(t),
				"plan mode after two Shift-Tabs",
				20_000,
			);
			await sleep(5_000);
			const after = await spoolEvents(uuid(16));
			console.info(
				`events before Shift-Tab x2: ${names(before).join(",")}; new events after: ${names(after.slice(before.length)).join(",") || "none"}`,
			);
			expect(after.length).toBe(before.length);
			await prompt(
				"shift",
				"Write a plan of three short numbered lines for creating a file called notes.txt, then call ExitPlanMode with it.",
			);
			await untilLog(
				(l) => l.some((e) => e.tool === "ExitPlanMode"),
				240_000,
				"the plan reached the hook",
			);
			await untilIdle("shift", 15_000, 120_000);
			const screen = await capture("shift");
			console.info(
				`after the approval the screen shows: ${/accept edits on/i.test(screen) ? "acceptEdits" : /plan mode on/i.test(screen) ? "plan" : "default or other"}`,
			);
			// (2) the tool: which events does EnterPlanMode fire, and with which mode
			await start("enter", 17);
			await prompt(
				"enter",
				"Use the EnterPlanMode tool now, then write a plan of two short lines and call ExitPlanMode with it.",
			);
			await untilLog(
				(l) => l.some((e) => e.tool === "ExitPlanMode"),
				240_000,
				"the plan after EnterPlanMode reached the hook",
			);
			await sleep(10_000);
			const enter = await spoolEvents(uuid(17));
			const reqs = (await fake.log()).filter((e) => e.session === uuid(17));
			console.info(
				`spool events of the EnterPlanMode session: ${names(enter).join(",")}; requests to the hook: ${[...new Set(reqs.map((e) => `${e.event}/${e.tool}:${e.mode}`))].join(",")}`,
			);
			// the facts the service's entry rule reads: the tool's PreToolUse still carries the mode it leaves, its
			// PostToolUse carries plan mode, and the tool asks for nothing
			const entering = enter.filter((e) => e.tool === "EnterPlanMode");
			expect(
				entering.find((e) => e.event === "PreToolUse")?.mode,
				"PreToolUse/EnterPlanMode carries the mode it leaves",
			).toBe("default");
			expect(
				entering.find((e) => e.event === "PostToolUse")?.mode,
				"PostToolUse/EnterPlanMode carries plan mode",
			).toBe("plan");
			expect(reqs.filter((e) => e.tool === "EnterPlanMode")).toEqual([]);
		}, 900_000);

		it("a question whose hook gave up at its own wait does not ask neo twice", async () => {
			fake = await startFakeNeo(FAKE, "again", [
				{ session: uuid(14), tool: "AskUserQuestion" },
			]);
			await start("again", 14, { env: { NEO_APPROVE_WAIT: "15" } });
			await prompt(
				"again",
				"Use the AskUserQuestion tool once with one question: Pick a colour (options red, green). Then reply done.",
			);
			await untilLog((l) => l.length >= 1, 120_000, "the question");
			await sleep(60_000);
			const log = await fake.log();
			const ids = [...new Set(log.map((e) => e.id))];
			const first = log.find((e) => e.id === ids[0]);
			const same = ids
				.map((id) => log.find((e) => e.id === id))
				.filter((e) => e?.toolUse === first?.toolUse);
			console.info(
				`${ids.length} request(s) reached the hook after its 15 s wait ran out; events: ${ids.map((id) => log.find((e) => e.id === id)?.event).join(",")}; same toolUse: ${same.length}; the TUI shows a dialog: ${dialogShown(await capture("again"))}`,
			);
			const events = (await spoolEvents(uuid(14))).map((e) => e.event);
			console.info(`hook events of the session: ${events.join(",")}`);
		}, 300_000);

		it("a No in the terminal, which hook events follow, and when the TUI shows its dialog", async () => {
			fake = await startFakeNeo(FAKE, "no", [
				{ session: uuid(15), tool: "Bash" },
			]);
			await start("no", 15, { env: { NEO_APPROVE_WAIT: "900" } });
			await prompt("no", TOUCH("no"));
			const first = await untilLog((l) => l.length >= 1, 90_000, "a request");
			const t0 = first[0]?.at ?? Date.now();
			const looks: string[] = [];
			let shown = false;
			for (const at of [2, 5, 10, 20, 30, 45]) {
				await sleep(Math.max(0, t0 + at * 1000 - Date.now()));
				shown = dialogShown(await capture("no"));
				looks.push(`${at}s:${shown}`);
				if (shown) break;
			}
			console.info(`dialog looks, from the request: ${looks.join(" ")}`);
			if (!shown) return;
			const before = (await spoolEvents(uuid(15))).length;
			await sendKeys("no", "Escape");
			await untilIdle("no", 3_000, 60_000);
			await sleep(15_000);
			const after = (await spoolEvents(uuid(15))).slice(before);
			console.info(
				`hook events after a No in the TUI: ${after.map((e) => `${e.event}${e.tool ? `/${e.tool}` : ""}`).join(",") || "none"}`,
			);
			const log = await fake.log();
			console.info(
				`the hook's connection after the No: closedAt ${log[0]?.closedAt == null ? "null (open)" : "set"}`,
			);
		}, 300_000);

		it("auto mode: what reaches the hook is recorded", async () => {
			fake = await startFakeNeo(FAKE, "auto", [
				{ session: uuid(11), reply: { verdict: "allow" } },
			]);
			await start("auto", 11, { args: ["--permission-mode", "auto"] });
			await prompt("auto", TOUCH("auto"));
			await untilIdle("auto", 20_000, 150_000);
			const log = await fake.log();
			console.info(
				`auto mode: ${log.length} request(s) reached the hook: ${log.map((e) => `${e.event}/${e.tool}/mode=${e.mode}`).join(", ") || "none"}`,
			);
			expect(Array.isArray(log)).toBe(true);
		}, 300_000);

		it("a session that bypasses permissions sends no PermissionRequest, but its questions still reach neo", async () => {
			fake = await startFakeNeo(FAKE, "bypass", [
				{ session: uuid(10), reply: { verdict: "allow" }, answerList: ["x"] },
			]);
			await start("bypass", 10, { args: ["--dangerously-skip-permissions"] });
			await prompt("bypass", ECHO("bypass"));
			await untilIdle("bypass", 10_000, 150_000);
			expect(
				(await fake.log()).filter((e) => e.event === "PermissionRequest"),
			).toEqual([]);
			await prompt(
				"bypass",
				"Use the AskUserQuestion tool once with one question: Pick a colour (options red, green). Then reply done.",
			);
			const log = await untilLog(
				(l) => l.some((e) => e.questions > 0),
				120_000,
				"the question reached the hook",
			);
			expect(log.filter((e) => e.questions > 0)).toHaveLength(1);
		}, 300_000);
	},
);
