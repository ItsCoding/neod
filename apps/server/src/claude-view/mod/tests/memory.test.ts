// Run with `claude plugin test` from the folder of the plugin as neod ships it (as bridge.test.ts). The memory part in Claude
// Code's own engine: the hooks, the calls and their shapes. What leaves the computer is tried in full in mod-memory.test.ts.
import { expect, mock, test } from "claude-code/testing";

const OPTIONS = {
	memory_url: "https://neo-host.example.com",
	memory_token: "neo_test_token",
};
const ROOT = "/home/user/work/garden-planner";
const DIR = "/home/user/.claude/projects/-home-user-work-garden-planner";
const SESSION = "11111111-1111-4111-8111-111111111111";
const at = (n: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, n)).toISOString();
const row = (n: number, type: string, message: object, extra = {}) =>
	`${JSON.stringify({ type, uuid: `aaaaaaaa-0000-4000-8000-00000000000${n}`, timestamp: at(n), cwd: ROOT, message, ...extra })}\n`;
const TRANSCRIPT =
	row(
		1,
		"user",
		{ role: "user", content: "OK-MESSAGE" },
		{ origin: { kind: "human" } },
	) +
	row(2, "assistant", {
		id: "m",
		content: [{ type: "thinking", thinking: "NO-THINKING" }],
	}) +
	row(3, "assistant", {
		id: "m",
		content: [
			{ type: "tool_use", id: "t", name: "Bash", input: { command: "make" } },
		],
	}) +
	row(
		4,
		"user",
		{ content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] },
		{
			toolUseResult: {
				stdout: "OK-OUTPUT password=NO-SECRET-4x9qZ",
				stderr: "",
			},
		},
	);

const SUMMARY = `<neod-memory tag="t" projects="p-garden">\nNOTES\n</neod-memory>`;

interface ReadOf {
	path: string;
	offset?: number;
	length?: number;
}

interface Sent {
	path: string;
	body: string;
}

/** The id the command that connected the computer wrote. */
const ID = "0123456789abcdef0123456789abcdef";

function setup(
	// biome-ignore lint/suspicious/noExplicitAny: the kit types `on` itself; this helper only forwards it
	on: any,
	choice: string,
	dataRules: string[] | undefined = [],
	/** False: no file with an id stands on this computer. */
	written = true,
) {
	const clock = mock.clock(on);
	const sent: Sent[] = [];
	const asked: string[] = [];
	/** The texts of each row added for a person to open: the line, then what Claude is given. */
	const rows: string[][] = [];
	const bytes = new TextEncoder().encode(TRANSCRIPT);
	const answers = new Map<string, unknown>();
	mock.store(on);
	on(
		"session.append",
		(
			_$: unknown,
			e: { message: { name?: string; content: { text: string }[] } },
			next: (event: unknown) => unknown,
		) => {
			if (e.message.name === "neo.memory")
				rows.push(e.message.content.map((block) => block.text));
			return next(e);
		},
	);
	on("env.get", (_$: unknown, e: { name: string }) => ({
		value: e.name === "HOME" ? "/home/user" : undefined,
	}));
	on("session.id", () => ({ value: SESSION }));
	on("session.usage", () => ({
		value: {
			startedAt: 0,
			context: {},
			rateLimits: [{ kind: "five_hour", percentUsed: 40, resetsAt: at(0) }],
		},
	}));
	on("session.identity", () => ({ value: { kind: "user", isVerified: true } }));
	on("process.run", () => ({
		value: { exitCode: 1, stdout: "", stderr: "" },
	}));
	on("session.root", () => ({ value: ROOT }));
	on("session.cwd", () => ({ value: ROOT }));
	on("session.repo", () => ({ value: null }));
	on("session.version", () => ({ value: { version: "2.1.357" } }));
	on("session.info", () => ({
		value: { transcriptPath: `${DIR}/${SESSION}.jsonl`, dataRules },
	}));
	on("session.redact", (_$: unknown, e: { text: string }) => ({
		value: e.text,
	}));
	on("fs.stat", (_$: unknown, e: { path: string }) => ({
		value: { realPath: e.path },
	}));
	on("fs.exists", () => ({ value: false }));
	on("fs.list", (_$: unknown, e: { path: string }) => ({
		value:
			e.path === DIR
				? [
						{
							name: `${SESSION}.jsonl`,
							kind: "file",
							size: bytes.length,
							mtimeMs: 0,
							isLink: false,
						},
					]
				: [],
	}));
	on("fs.read", (_$: unknown, e: ReadOf) => {
		if (e.path.endsWith("/.config/neo/installation")) {
			if (!written) throw new Error("ENOENT");
			return { value: `${ID}\n` };
		}
		const start = e.offset ?? 0;
		const part = bytes.slice(start, start + (e.length ?? bytes.length));
		return {
			value: { base64: btoa(String.fromCharCode(...part)) },
		};
	});
	on("command.register", () => ({ value: undefined }));
	on("tool.register", (_$: unknown, e: { name: string }) => ({
		value: { tool: `mcp__neo__${e.name}` },
	}));
	// what the engine does with a prompt in the end: it enters with what the hooks put beside it
	on(
		"prompt.submit",
		(_$: unknown, e: { text: string; context?: string[] }) => ({
			text: e.text,
			context: e.context,
		}),
	);
	on("command.list", () => ({ value: [] }));
	on("prompt.read", () => ({ value: { text: "", cursor: 0 } }));
	on("ui.log", () => ({ value: undefined }));
	on(
		"tool.call",
		{ tool: "AskUserQuestion" },
		async (_$: unknown, e: { questions: { question: string }[] }) => {
			const { question } = e.questions[0] as { question: string };
			asked.push(question);
			// a person reads before answering
			await clock.sleep(2_000);
			return {
				result: { questions: e.questions, answers: { [question]: choice } },
			};
		},
	);
	on(
		"http.fetch",
		(_$: unknown, e: { url: string; init: { body: string } }) => {
			const path = e.url.split("/").at(-1) as string;
			sent.push({ path, body: e.init.body });
			const request = JSON.parse(e.init.body);
			if (path === "answer")
				answers.set(request.localId, {
					localId: request.localId,
					answer: request.answer,
					older: request.older ?? null,
					revision: 1,
					now: 1,
					...(request.answer === "yes" ? { yesAt: 1 } : {}),
				});
			const reply =
				path === "hello"
					? {
							projects: request.folders.map(
								(f: { localId: string }) =>
									answers.get(f.localId) ?? {
										localId: f.localId,
										answer: null,
										older: null,
										revision: 0,
										now: 1,
									},
							),
						}
					: path === "answer"
						? answers.get(request.localId)
						: path === "summary"
							? { text: SUMMARY, project: "p-garden" }
							: path === "remember"
								? { id: "f1", outcome: "added" }
								: path === "mcp"
									? {
											jsonrpc: "2.0",
											id: 1,
											result: { content: [{ type: "text", text: "FOUND" }] },
										}
									: {
											stored: (request.rows ?? request.events).length,
											known: 0,
										};
			return {
				value: {
					status: 200,
					ok: true,
					headers: {},
					text: JSON.stringify(reply),
				},
			};
		},
	);
	on("session.start", () => ({ cwd: ROOT }));
	return { clock, sent, asked, rows };
}

const start = { surface: "terminal", isInteractive: true, cwd: ROOT } as const;

test(
	"asks at the start and sends nothing but the name until it has a Yes",
	{ options: OPTIONS },
	async ($, on) => {
		const { clock, sent, asked } = setup(on, "Yes");
		await $.session.start(start);
		await clock.settle();
		expect(asked.length).toBe(1);
		expect(sent.length).toBeGreaterThan(0);
		expect(sent.every((s) => s.path === "hello")).toBe(true);
		expect(JSON.parse(sent[0]?.body ?? "{}").installation).toBe(ID);
		// a Yes takes effect a minute after the last question
		await clock.advance(50_000);
		expect(sent.every((s) => s.path === "hello")).toBe(true);
		await clock.advance(20_000);
		const rows = sent.filter((s) => s.path === "rows");
		expect(rows.length).toBeGreaterThan(0);
		const all = sent.map((s) => s.body).join("");
		expect(all).toContain("OK-MESSAGE");
		expect(all).toContain("OK-OUTPUT");
		expect(all).not.toContain("NO-THINKING");
		expect(all).not.toContain("NO-SECRET");
		expect(all).not.toContain("/home/user");
	},
);

test(
	"sends no conversation after a No",
	{ options: OPTIONS },
	async ($, on) => {
		const { clock, sent } = setup(on, "No", [], false);
		await $.session.start(start);
		await clock.advance(5_000);
		expect(sent.map((s) => s.path)).toContain("answer");
		expect(sent.map((s) => s.path)).not.toContain("rows");
		// without the file: one made with the engine's random bytes and kept in its store
		expect(JSON.parse(sent[0]?.body ?? "{}").installation).toMatch(
			/^[0-9a-f]{32}$/,
		);
	},
);

test(
	"does nothing under an organisation's data rule",
	{ options: OPTIONS },
	async ($, on) => {
		const { clock, sent, asked } = setup(on, "Yes", ["hipaa"]);
		await $.session.start(start);
		await clock.advance(120_000);
		expect(asked.length).toBe(0);
		expect(sent.length).toBe(0);
	},
);

test(
	"after a Yes: the summary comes with the first prompt, the tools answer, and only typed commands remember",
	{ options: OPTIONS },
	async ($, on) => {
		const { clock, sent, rows } = setup(on, "Yes");
		await $.session.start(start);
		await clock.settle();
		await clock.advance(70_000);
		const typed = { wait: false, origin: { kind: "composer" as const } };
		const given = () => rows.filter((row) => row[1] === SUMMARY).length;
		const first = await $.prompt.submit({ ...typed, text: "hello" });
		// as a row a person can open, not beside the prompt as well
		expect(given()).toBe(1);
		expect((first.context ?? []).includes(SUMMARY)).toBe(false);
		await $.prompt.submit({ ...typed, text: "again" });
		expect(given()).toBe(1);
		const found = await $.tool.call({
			tool: "mcp__neo__memory_search",
			query: "hose",
		});
		expect(found.result).toBe("FOUND");
		// a plugin's run is not the owner typing
		const run = await $.command.run({
			command: "neo-remember",
			args: "x",
			origin: { kind: "sdk" },
			presentation: { isFullscreen: false, columns: 80 },
		});
		expect(run.text).toContain("only when you type it here");
		expect(sent.map((s) => s.path)).not.toContain("remember");
	},
);

test(
	"notes a model request and a Bash call, passes both through and sends numbers",
	{ options: OPTIONS },
	async ($, on) => {
		const { clock, sent } = setup(on, "Yes");
		const result = {
			turnId: "t1",
			index: 0,
			answer: "",
			toolUses: [],
			stopReason: "end_turn",
			usage: {
				model: "claude-opus-5-6",
				input_tokens: 1,
				output_tokens: 2,
				cache_read_input_tokens: 3,
				cache_creation_input_tokens: 4,
			},
		};
		// biome-ignore lint/correctness/useYield: a stream without pieces
		on("turn.step", async function* () {
			return result;
		} as never);
		on("tool.call", { tool: "Bash" }, () => ({ result: { stdout: "OK" } }));
		on("turn.complete", () => ({ text: "" }));
		await $.session.start(start);
		await clock.advance(120_000);
		const stream = $.turn.step({
			turnId: "t1",
			index: 0,
			model: "claude-opus-5-6",
			messageCount: 1,
		});
		let piece = await stream.next();
		while (!piece.done) piece = await stream.next();
		expect(piece.value).toEqual(result);
		const ran = await $.tool.call({ tool: "Bash", command: "ls" });
		expect(ran).toEqual({ result: { stdout: "OK" } });
		await $.turn.complete({
			turnId: "t1",
			reason: "answer",
			answer: "",
			durationMs: 0,
			isAborted: false,
		});
		await clock.advance(10_000);
		const activity = sent
			.filter((s) => s.path === "activity")
			.map((s) => s.body)
			.join("");
		expect(activity).toContain("five_hour");
		expect(activity).toContain("claude-opus-5-6");
		expect(activity).not.toContain("/home/user");
	},
);
