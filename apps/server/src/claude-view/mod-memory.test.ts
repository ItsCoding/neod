import { fencedMemory, MemoryRow } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { prepareRow } from "./mod/hooks/memory/memory-rows.js";
import { sendable } from "./mod/hooks/memory/send.js";
import {
	append,
	claudeCode,
	computer,
	DIR,
	given,
	HOME,
	Neod,
	OLDER,
	OPTIONS,
	pass,
	ROOT,
	SESSION,
	START,
	settle,
	TOKEN,
	write,
} from "./mod-memory-harness.js";

const CURRENT = `${DIR}/${SESSION}.jsonl`;
const SECOND = "33333333-3333-4333-8333-333333333333";
const DAY = 86_400_000;
/** How long after the last question a Yes takes effect. */
const HOLD = 60_000;
const QUIET =
	"neod will remember this project from now on. /neo-memory to undo.";

let serial = 0;
const uuid = () =>
	`aaaaaaaa-0000-4000-8000-${String(++serial).padStart(12, "0")}`;
const row = (type: string, extra: object = {}) => {
	const id = uuid();
	return {
		type,
		uuid: id,
		// written after the questions were answered
		timestamp: new Date(START + 30_000 + serial).toISOString(),
		cwd: ROOT,
		sessionId: SESSION,
		isSidechain: false,
		gitBranch: "branch",
		...extra,
	};
};
const typed = (text: string, extra: object = {}) =>
	row("user", {
		origin: { kind: "human" },
		promptSource: "typed",
		message: { role: "user", content: text },
		...extra,
	});
const say = (part: object, id = "msg_1", extra: object = {}) =>
	row("assistant", {
		message: { id, role: "assistant", content: [part] },
		...extra,
	});
const answer = (text: string, id?: string) => say({ type: "text", text }, id);
const use = (
	id: string,
	name: string,
	input: object,
	message = "msg_1",
	extra: object = {},
) => say({ type: "tool_use", id, name, input }, message, extra);
const result = (
	id: string,
	content: unknown,
	toolUseResult?: unknown,
	extra: object = {},
) =>
	row("user", {
		message: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: id, content }],
		},
		toolUseResult,
		...extra,
	});
const ran = (
	id: string,
	command: string,
	printed: string,
	message?: string,
) => [
	use(id, "Bash", { command }, message),
	result(id, printed, { stdout: printed, stderr: "" }),
];
const lines = (rows: unknown[]) =>
	rows.map((r) => `${JSON.stringify(r)}\n`).join("");

const GITHUB_TOKEN = `ghp_${"MARKTOKEN0123456789abcdefghijklmnop".slice(0, 36)}`;

/** Every row type, with a mark in every place that must not leave (NO-…) and in every place that must (OK-…). */
function transcript() {
	const bang = typed("<bash-input> echo OK-BANG</bash-input>", {
		origin: undefined,
		promptSource: undefined,
	});
	return [
		{ type: "mode", mode: "NO-MODE" },
		{ type: "file-history-snapshot", snapshot: "NO-SNAPSHOT" },
		{ type: "queue-operation", content: "NO-QUEUE" },
		{ type: "last-prompt", lastPrompt: "NO-LAST-PROMPT" },
		row("system", { content: "NO-SYSTEM" }),
		row("summary", { summary: "NO-SUMMARY" }),
		row("progress", { data: "NO-PROGRESS" }),
		row("api-request-blob", { message: { content: "NO-API" } }),
		row("something-new", { message: { content: "NO-UNKNOWN" } }),
		row("attachment", {
			attachment: { type: "file", content: "NO-ATTACHED-FILE" },
		}),
		row("attachment", {
			attachment: { type: "hook_additional_context", content: ["NO-HOOK"] },
		}),
		row("attachment", {
			attachment: { type: "session_context", content: "NO-CONTEXT" },
		}),
		typed("NO-META", { isMeta: true }),
		typed("NO-COMPACT", { isCompactSummary: true }),
		typed("NO-TASK-NOTE", { origin: { kind: "task-notification" } }),
		typed(
			"<system-reminder>NO-REMINDER</system-reminder>\nOK-MESSAGE please\n<ide_selection>NO-IDE</ide_selection>",
		),
		typed("<teammate-message>NO-TEAM</teammate-message>"),
		typed("<local-command-stdout>NO-LOCAL-OUT</local-command-stdout>"),
		row("user", {
			origin: { kind: "human" },
			message: {
				role: "user",
				content: [
					{ type: "text", text: "OK-WITH-PICTURE" },
					{ type: "image", source: { type: "base64", data: "NO-IMAGE" } },
					{ type: "document", source: { data: "NO-DOCUMENT" } },
				],
			},
		}),
		say({ type: "thinking", thinking: "NO-THINKING", signature: "NO-SIG" }),
		say({ type: "redacted_thinking", data: "NO-REDACTED" }),
		answer("OK-ANSWER"),
		say({ type: "text", text: "NO-API-ERROR" }, "msg_1", {
			isApiErrorMessage: true,
		}),
		row("assistant", {
			message: {
				model: "<synthetic>",
				content: [{ type: "text", text: "NO-SYNTHETIC" }],
			},
		}),
		...ran("t1", "echo OK-COMMAND", "OK-OUTPUT"),
		use("t2", "Read", { file_path: `${ROOT}/src/OK-READ-NAME.ts` }),
		result("t2", "NO-READ-RESULT", { file: { content: "NO-READ-FILE" } }),
		use("t3", "Grep", { pattern: "OK-PATTERN", path: ROOT }),
		result("t3", "NO-GREP-RESULT"),
		use("t4", "WebFetch", {
			url: "https://example.com/OK-PAGE?t=NO-URL-QUERY",
			prompt: "NO-WEB-PROMPT",
		}),
		result("t4", "NO-WEB-RESULT"),
		use("t5", "mcp__notes__save", { text: "NO-MCP-INPUT" }),
		result("t5", "NO-MCP-RESULT"),
		use("t6", "Task", { prompt: "NO-TASK-PROMPT" }),
		result("t6", "NO-TASK-RESULT"),
		use("t7", "TodoWrite", { todos: ["NO-TODO"] }),
		use("t8", "AskUserQuestion", { questions: ["NO-QUESTION"] }),
		use("t9", "Edit", {
			file_path: `${ROOT}/a.ts`,
			old_string: "OK-BEFORE",
			new_string: "OK-CHANGE",
		}),
		result("t9", "NO-EDIT-RESULT", { originalFile: "NO-ORIGINAL-FILE" }),
		use("t10", "Write", {
			file_path: `${ROOT}/.env`,
			content: "X=NO-ENV-WRITE",
		}),
		result("t10", "NO-ENV-RESULT"),
		use("t11", "Edit", {
			file_path: `${HOME}/.ssh/config`,
			old_string: "NO-SSH-BEFORE",
			new_string: "NO-SSH-AFTER",
		}),
		...ran("t12", "set -a && . ./.env && node run.js", "NO-ENV-OUTPUT"),
		// (an answer of its own: what `.` left behind is not known)
		...ran("t13", "cat src/OK-CAT-NAME.ts", "NO-CAT-OUTPUT", "msg_1b"),
		...ran("t14", "cat > .env <<EOF\nNO-HEREDOC\nEOF", "NO-HEREDOC-OUT"),
		...ran("t15", "env", "DB_PASSWORD=NO-LABELLED-SECRET-9x\nPATH=/bin"),
		typed(`the token is ${GITHUB_TOKEN} and ENGINE-ONLY-SECRET`),
		row("attachment", {
			attachment: {
				type: "queued_command",
				commandMode: "prompt",
				origin: { kind: "human" },
				prompt: "OK-QUEUED",
			},
		}),
		row("attachment", {
			attachment: {
				type: "queued_command",
				commandMode: "task-notification",
				prompt: "NO-QUEUED-NOTE",
			},
		}),
		bang,
		typed("<bash-stdout>OK-BANG-OUT</bash-stdout><bash-stderr></bash-stderr>", {
			origin: undefined,
			promptSource: undefined,
			parentUuid: bang.uuid,
		}),
		typed("NO-OTHER-FOLDER", { cwd: `${HOME}/work/elsewhere` }),
		typed("NO-SIBLING", { cwd: `${ROOT}-private` }),
		typed("NO-NESTED", { cwd: `${ROOT}/vendor/inner` }),
		typed("NO-CWD", { cwd: undefined }),
		typed("NO-LINKED", { cwd: `${ROOT}/link` }),
		use("t16", "Write", {
			file_path: `${ROOT}/vendor/inner/x.ts`,
			content: "NO-NESTED-WRITE",
		}),
		answer("OK-LAST-ANSWER", "msg_2"),
	];
}

const MARKS = [
	...new Set(JSON.stringify(transcript()).match(/(NO|OK)-[A-Z-]+/g)),
];
const NEVER = MARKS.filter((mark) => mark.startsWith("NO-"));
const EXPECTED = MARKS.filter((mark) => mark.startsWith("OK-"));
const SECRETS = [GITHUB_TOKEN, "ENGINE-ONLY-SECRET"];

/** A computer with a project that is not a repository, a session that is going on, two older ones and a subagent. */
function setup(replies: unknown[] = []) {
	const pc = computer();
	pc.replies = [...replies] as never;
	pc.links.set(`${ROOT}/link`, `${HOME}/work/elsewhere`);
	write(pc, `${ROOT}/vendor/inner/.git/HEAD`, "ref: x");
	write(pc, CURRENT, lines(transcript()), START + 40_000);
	for (const [id, text] of [
		[OLDER, "OLD-ONE"],
		[SECOND, "OLD-TWO"],
	] as const)
		write(
			pc,
			`${DIR}/${id}.jsonl`,
			lines([
				typed(text, {
					sessionId: id,
					timestamp: new Date(START - 5 * DAY).toISOString(),
				}),
			]),
			START - 5 * DAY,
		);
	write(
		pc,
		`${DIR}/${SESSION}/subagents/agent-a1b2.jsonl`,
		lines([
			typed("OK-SUBAGENT-TASK", { isSidechain: true, origin: undefined }),
			answer("OK-SUBAGENT-ANSWER"),
		]),
	);
	return pc;
}

const YES_ALL = ["Yes", "Yes, send these 2 sessions"];
const YES_NEW = ["Yes", "No, only from now on"];

async function run(replies: unknown[], options: object = {}) {
	const pc = Object.assign(setup(replies), options);
	const neod = new Neod();
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 60_000);
	expect(neod.refused).toEqual([]);
	return { pc, neod, claude };
}

const found = (neod: Neod, marks: string[]) =>
	marks.filter((mark) => neod.bytes().includes(mark));

/** Nothing but names: no path of any kind, no mark, no word of a conversation. */
function onlyNames(neod: Neod) {
	expect(found(neod, [...MARKS, ...SECRETS, "OLD-ONE", "OLD-TWO"])).toEqual([]);
	for (const path of [HOME, "~/", "/work", ".claude", "jsonl", SESSION])
		expect(neod.bytes()).not.toContain(path);
}

describe("what leaves the computer", () => {
	it("is the folder's name, its random id and the installation's while there is no answer", async () => {
		const { pc, neod } = await run([]);
		expect(pc.asked).toHaveLength(1);
		expect(neod.paths().every((path) => path === "hello")).toBe(true);
		expect(neod.sent.length).toBeGreaterThan(0);
		for (const { body } of neod.sent) {
			const sent = JSON.parse(body);
			expect(Object.keys(sent)).toEqual(["v", "installation", "folders"]);
			expect(sent.installation).toMatch(/^[0-9a-f]{32}$/);
			for (const folder of sent.folders) {
				expect(Object.keys(folder)).toEqual(["localId", "name"]);
				expect(folder.name).toBe("garden-planner");
			}
		}
		onlyNames(neod);
	});

	for (const [name, reply] of [
		["Only facts", "Only facts, no full conversation"],
		["No", "No"],
		["Ask later", "Ask later"],
		[
			"Esc",
			new Error("$.ui.ask: no answer (The user doesn't want to proceed)"),
		],
	] as const)
		it(`is the answer and no conversation after ${name}`, async () => {
			const { neod } = await run([reply]);
			expect(neod.paths()).toContain("answer");
			expect(neod.paths()).not.toContain("rows");
			const stored = neod.sent
				.filter((s) => s.url.endsWith("/answer"))
				.map((s) => JSON.parse(s.body));
			for (const sent of stored) {
				expect(sent.answer).toBe(
					name === "Only facts" ? "facts" : name === "No" ? "no" : "later",
				);
				if (sent.answer !== "facts") {
					expect(sent).not.toHaveProperty("folder");
					expect(sent).not.toHaveProperty("repository");
					onlyNames(neod);
				}
			}
			expect(found(neod, [...MARKS, ...SECRETS])).toEqual([]);
		});

	it("after Yes is what was typed, answered, run and changed, and nothing else", async () => {
		const { neod } = await run(YES_ALL);
		expect(found(neod, NEVER)).toEqual([]);
		expect(found(neod, SECRETS)).toEqual([]);
		expect(found(neod, EXPECTED)).toEqual(EXPECTED);
		expect(found(neod, ["OLD-ONE", "OLD-TWO"])).toEqual(["OLD-ONE", "OLD-TWO"]);
		// no home folder and no place of the transcripts anywhere
		expect(neod.bytes()).not.toContain(HOME);
		expect(neod.bytes()).not.toContain("jsonl");
		const rows = neod.all();
		expect(new Set(rows.map((r) => r.uuid)).size).toBe(rows.length);
		expect(neod.known).toBe(0);
		expect(rows.find((r) => r.text.includes("OK-SUBAGENT"))?.lane).toBe("a1b2");
		expect(rows.find((r) => r.file?.includes("OK-READ-NAME"))).toMatchObject({
			kind: "read",
			text: "",
			file: "~/work/garden-planner/src/OK-READ-NAME.ts",
		});
		expect(rows.find((r) => r.file?.includes("OK-CAT-NAME"))).toMatchObject({
			kind: "read",
		});
		// a command that does more with `.env` than read it sends its program's name, and the row says so to neod
		for (const name of ["set", "cat"]) {
			const fromEnv = rows.find((r) => r.kind === "command" && r.text === name);
			expect(fromEnv?.output).toBeUndefined();
			expect(fromEnv?.outputLeftOut).toBe(true);
		}
		expect(rows.find((r) => r.text === "echo OK-COMMAND")).not.toHaveProperty(
			"outputLeftOut",
		);
		const first = neod.sent.find((s) => s.url.endsWith("/rows"));
		expect(JSON.parse(first?.body ?? "{}").title).toBe("OK-MESSAGE please");
		const answered = neod.sent.find((s) => s.url.endsWith("/answer"));
		expect(JSON.parse(answered?.body ?? "{}")).toMatchObject({
			answer: "yes",
			folder: "~/work/garden-planner",
		});
	});

	it("after Yes, only from now on, leaves the older sessions here", async () => {
		const { neod } = await run(YES_NEW);
		expect(found(neod, ["OK-MESSAGE"])).toEqual(["OK-MESSAGE"]);
		expect(found(neod, ["OLD-ONE", "OLD-TWO"])).toEqual([]);
	});

	it("is nothing more after a change to No in the middle, from the app", async () => {
		const pc = setup(YES_NEW);
		const neod = new Neod();
		const claude = claudeCode(pc, neod);
		let before = 0;
		neod.onRows = () => {
			before = neod.sent.length;
			neod.decide("no");
		};
		await claude.start();
		await pass(pc, 60_000);
		expect(neod.all()).toEqual([]);
		append(pc, CURRENT, lines([typed("AFTER-NO")]));
		await claude.turn();
		await pass(pc, 3_600_000);
		expect(neod.paths().slice(before).includes("rows")).toBe(false);
		expect(neod.bytes()).not.toContain("AFTER-NO");
	});

	it("is nothing more after No is chosen on the computer while it sends", async () => {
		const pc = setup(YES_NEW);
		const neod = new Neod();
		const claude = claudeCode(pc, neod);
		append(
			pc,
			CURRENT,
			lines(Array.from({ length: 1200 }, (_, i) => answer(`MANY-${i}`))),
		);
		// neod does not get to hear of the No: the computer alone must stop
		const fetch = neod.fetch.bind(neod);
		let heard = true;
		neod.fetch = async (url, init) => {
			if (!heard && !url.endsWith("/rows")) throw new Error("away");
			return fetch(url, init);
		};
		let deliveries = 0;
		neod.onRows = async () => {
			deliveries++;
			if (deliveries > 1) return;
			heard = false;
			pc.replies = ["No"];
			await claude.command();
		};
		await claude.start();
		await pass(pc, 3_600_000);
		expect(deliveries).toBe(1);
		append(pc, CURRENT, lines([typed("AFTER-NO")]));
		await claude.turn();
		expect(deliveries).toBe(1);
		expect(neod.bytes()).not.toContain("AFTER-NO");
	});

	it("never sends what was written while the answer was No, after a Yes again from now on", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		pc.replies = ["No"];
		await claude.command();
		pc.now += 1_000;
		append(
			pc,
			CURRENT,
			lines([typed("WHILE-NO", { timestamp: new Date(pc.now).toISOString() })]),
		);
		await claude.turn();
		pc.now += 1_000;
		pc.replies = [...YES_NEW];
		await claude.command();
		pc.now += 1_000;
		append(
			pc,
			CURRENT,
			lines([
				typed("AGAIN-YES", { timestamp: new Date(pc.now).toISOString() }),
			]),
		);
		await claude.turn();
		await pass(pc, 60_000);
		expect(neod.bytes()).toContain("AGAIN-YES");
		expect(neod.bytes()).not.toContain("WHILE-NO");
	});
});

describe("a folder that was answered No", () => {
	const OTHER = `${HOME}/work/private-thing`;

	it("stays out of another project's sessions, also through a link", async () => {
		const pc = computer();
		const neod = new Neod();
		pc.root = OTHER;
		pc.replies = ["No"];
		await claudeCode(pc, neod).start();
		pc.root = ROOT;
		pc.replies = [...YES_NEW];
		pc.links.set(`${ROOT}/link/y.ts`, `${OTHER}/y.ts`);
		write(pc, CURRENT, "");
		const claude = claudeCode(pc, neod);
		await claude.start();
		pc.now += 1_000;
		const later = { timestamp: new Date(pc.now).toISOString() };
		append(
			pc,
			CURRENT,
			lines([
				typed("OK-HERE", later),
				typed("NO-THERE", { ...later, cwd: OTHER }),
				use(
					"a",
					"Write",
					{ file_path: `${OTHER}/x.ts`, content: "NO-WRITE" },
					"m1",
					later,
				),
				use(
					"b",
					"Write",
					{ file_path: "link/y.ts", content: "NO-LINK" },
					"m1",
					later,
				),
				use("c", "Read", { file_path: `${OTHER}/NO-NAME` }, "m1", later),
				use(
					"e",
					"Write",
					{ file_path: "~/work/private-thing/z", content: "NO-TILDE" },
					"m1",
					later,
				),
				use(
					"f",
					"Write",
					{ file_path: `/var${OTHER}/w`, content: "NO-VAR" },
					"m1",
					later,
				),
				use(
					"d",
					"Write",
					{ file_path: "/etc/NO-OUTSIDE", content: "x" },
					"m1",
					later,
				),
			]),
		);
		await claude.turn();
		await pass(pc, HOLD);
		expect(found(neod, ["OK-HERE", '"text":"Write"'])).toHaveLength(2);
		expect(
			found(neod, [
				"NO-THERE",
				"NO-OUTSIDE",
				"NO-WRITE",
				"NO-LINK",
				"NO-NAME",
				"NO-TILDE",
				"NO-VAR",
			]),
		).toEqual([]);
	});

	it("is not inherited once it is a repository of its own", async () => {
		const pc = computer();
		const neod = new Neod();
		pc.replies = ["No"];
		await claudeCode(pc, neod).start();
		pc.repo = { root: ROOT, remote: "https://example.com/owner/new" };
		pc.replies = [...YES_NEW];
		write(pc, CURRENT, "");
		const claude = claudeCode(pc, neod);
		await claude.start();
		pc.now += 1_000;
		append(
			pc,
			CURRENT,
			lines([typed("OK-AGAIN", { timestamp: new Date(pc.now).toISOString() })]),
		);
		await claude.turn();
		await pass(pc, HOLD);
		expect(pc.asked).toHaveLength(2);
		expect(neod.bytes()).toContain("OK-AGAIN");
	});
});

describe("older sessions after a change of the answer", () => {
	it("are not taken as wanted from before while the question is open", async () => {
		const { pc, neod, claude } = await run(YES_ALL);
		pc.replies = ["No"];
		await claude.command();
		pc.replies = ["Yes"];
		await claude.command();
		await pass(pc, 3_600_000);
		expect(pc.asked).toHaveLength(5);
		// the question is still open: the Yes is not in effect, neod has the No
		expect([...neod.answers.values()][0]).toMatchObject({ answer: "no" });
		await claudeCode(pc, neod).start();
		expect(pc.asked).toHaveLength(6);
		expect(pc.asked.at(-1)?.question).toContain("Send the older sessions too?");
	});

	it("are sent when chosen before this computer heard of a Yes given anew in the app", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		expect(found(neod, ["OLD-ONE", "OLD-TWO"])).toEqual([]);
		pc.now += 3_600_000;
		neod.decide("no");
		pc.now += 3_600_000;
		neod.decide("yes");
		pc.now += 1_000;
		pc.replies = [...YES_ALL];
		await claude.command();
		await pass(pc, 120_000);
		expect(pc.logs.join("\n")).toContain("Sending 2 older sessions");
		expect(found(neod, ["OLD-ONE", "OLD-TWO"])).toEqual(["OLD-ONE", "OLD-TWO"]);
	});
});

describe("what else must hold", () => {
	it("asks nothing more when neod turns a Yes into a No", async () => {
		const pc = setup(YES_ALL);
		const neod = new Neod();
		const fetch = neod.fetch.bind(neod);
		// the project is blocked for all computers: neod learns which it is from the Yes
		neod.fetch = async (url, init) => {
			const reply = await fetch(url, init);
			if (!url.endsWith("/answer")) return reply;
			neod.decide("no");
			const [localId, project] = [...neod.answers][0] as [string, object];
			return { ...reply, text: JSON.stringify({ localId, ...project }) };
		};
		await claudeCode(pc, neod).start();
		await pass(pc, 60_000);
		// the two questions of the Yes, and none after the No
		expect(pc.asked).toHaveLength(2);
		expect(neod.paths()).not.toContain("rows");
	});

	it("does not ask again and again when a stop contradicts itself", async () => {
		const pc = setup(YES_ALL);
		const neod = new Neod();
		const fetch = neod.fetch.bind(neod);
		let deliveries = 0;
		neod.fetch = async (url, init) => {
			if (!url.endsWith("/rows")) return fetch(url, init);
			deliveries++;
			return {
				status: 200,
				ok: true,
				text: JSON.stringify({ stop: true, answer: "yes" }),
			};
		};
		await claudeCode(pc, neod).start();
		await pass(pc, 60_000);
		expect(deliveries).toBe(1);
	});

	it("names no older sessions with a No", async () => {
		const { pc, neod, claude } = await run(YES_ALL);
		pc.replies = ["No"];
		await claude.command();
		const no = neod.sent
			.filter((s) => s.url.endsWith("/answer"))
			.map((s) => JSON.parse(s.body))
			.at(-1);
		expect(Object.keys(no)).toEqual(["v", "localId", "name", "answer"]);
	});

	it("drops an old Yes for a folder that became another project, also in a script", async () => {
		const { pc, neod } = await run(YES_NEW);
		const count = neod.paths().filter((p) => p === "rows").length;
		pc.repo = { root: ROOT, remote: "https://example.com/work/theirs" };
		pc.interactive = false;
		pc.now += 1_000;
		append(pc, CURRENT, lines([typed("NO-NEW-OWNER")]));
		await claudeCode(pc, neod).start();
		await pass(pc, 60_000);
		expect(neod.paths().filter((p) => p === "rows")).toHaveLength(count);
		expect(neod.bytes()).not.toContain("NO-NEW-OWNER");
	});

	/** An approved folder that is no repository, and one inside it answered No. */
	const WORK = `${HOME}/work`;
	const OUTER = `${DIR}-work`;
	async function outerYesInnerNo(inner: string, innerDir: string) {
		const pc = computer();
		const neod = new Neod();
		write(pc, `${OUTER}/${SESSION}.jsonl`, "");
		write(pc, `${innerDir}/${SECOND}.jsonl`, "");
		pc.root = WORK;
		pc.dir = OUTER;
		pc.replies = [...YES_NEW];
		await claudeCode(pc, neod).start();
		await pass(pc, HOLD);
		pc.root = inner;
		pc.dir = innerDir;
		pc.replies = ["No"];
		await claudeCode(pc, neod, OPTIONS, SECOND).start();
		await pass(pc, HOLD);
		return { pc, neod };
	}
	/** A row written now about the folder `cwd`, in the outer folder's session. */
	async function fromOuter(
		pc: ReturnType<typeof computer>,
		neod: Neod,
		mark: string,
		cwd: string,
	) {
		pc.root = WORK;
		pc.dir = OUTER;
		pc.repo = null;
		pc.interactive = true;
		const claude = claudeCode(pc, neod);
		await claude.start();
		pc.now += 1_000;
		append(
			pc,
			`${OUTER}/${SESSION}.jsonl`,
			lines([
				typed("OUTER-GOES-ON", {
					cwd: WORK,
					timestamp: new Date(pc.now).toISOString(),
				}),
				typed(mark, { cwd, timestamp: new Date(pc.now).toISOString() }),
			]),
		);
		await claude.turn();
		await pass(pc, HOLD);
		// the outer folder itself still sends
		expect(neod.bytes()).toContain("OUTER-GOES-ON");
	}

	it("keeps a No when the folder became another project in a script", async () => {
		const { pc, neod } = await outerYesInnerNo(ROOT, DIR);
		pc.repo = { root: ROOT, remote: "https://example.com/work/theirs" };
		pc.interactive = false;
		pc.now += 1_000;
		append(
			pc,
			`${DIR}/${SECOND}.jsonl`,
			lines([
				typed("NO-SCRIPT", { timestamp: new Date(pc.now).toISOString() }),
			]),
		);
		await claudeCode(pc, neod, OPTIONS, SECOND).start();
		await pass(pc, HOLD);
		expect(neod.bytes()).not.toContain("NO-SCRIPT");

		await fromOuter(pc, neod, "NO-FROM-OUTER", ROOT);
		expect(neod.bytes()).not.toContain("NO-FROM-OUTER");
	});

	it("does not take a folder of its own inside an approved one with the outer Yes in a script", async () => {
		// the folder answered No was renamed: its new name is a folder neod was never asked about
		const { pc, neod } = await outerYesInnerNo(
			`${WORK}/private`,
			`${DIR}-work-private`,
		);
		const renamed = `${WORK}/secret`;
		pc.root = renamed;
		pc.dir = `${DIR}-work-secret`;
		pc.interactive = false;
		pc.now += 1_000;
		const at = new Date(pc.now).toISOString();
		write(
			pc,
			`${pc.dir}/${SECOND}.jsonl`,
			lines([typed("NO-RENAMED", { cwd: renamed, timestamp: at })]),
		);
		const asked = pc.asked.length;
		await claudeCode(pc, neod, OPTIONS, SECOND).start();
		await pass(pc, HOLD);
		expect(pc.asked).toHaveLength(asked);
		expect(neod.bytes()).not.toContain("NO-RENAMED");

		await fromOuter(pc, neod, "NO-RENAMED-FROM-OUTER", renamed);
		expect(neod.bytes()).not.toContain("NO-RENAMED-FROM-OUTER");
	});

	it("sends from a repository inside the folder once that has its own Yes", async () => {
		const pc = computer();
		const neod = new Neod();
		const inner = `${ROOT}/vendor/inner`;
		write(pc, `${inner}/.git/HEAD`, "ref: x");
		write(pc, CURRENT, "");
		pc.replies = [...YES_NEW];
		await claudeCode(pc, neod).start();
		await pass(pc, 1_000);
		pc.root = inner;
		pc.dir = `${DIR}-vendor-inner`;
		pc.repo = { root: inner, remote: "https://example.com/owner/inner" };
		pc.replies = ["Yes"];
		await claudeCode(pc, neod, OPTIONS, SECOND).start();
		expect(pc.asked).toHaveLength(2);
		await pass(pc, HOLD);
		pc.root = ROOT;
		pc.dir = DIR;
		pc.repo = null;
		const claude = claudeCode(pc, neod);
		await claude.start();
		pc.now += 1_000;
		append(
			pc,
			CURRENT,
			lines([
				typed("OK-INNER", {
					cwd: inner,
					timestamp: new Date(pc.now).toISOString(),
				}),
			]),
		);
		await claude.turn();
		await pass(pc, HOLD);
		expect(neod.bytes()).toContain("OK-INNER");
	});

	it("takes neod's word for a repository inside the folder", async () => {
		const pc = computer();
		const neod = new Neod();
		const inner = `${ROOT}/vendor/inner`;
		write(pc, `${inner}/.git/HEAD`, "ref: x");
		write(pc, CURRENT, "");
		pc.replies = [...YES_NEW];
		await claudeCode(pc, neod).start();
		await pass(pc, HOLD);
		pc.root = inner;
		pc.dir = `${DIR}-vendor-inner`;
		pc.repo = { root: inner, remote: "https://example.com/owner/inner" };
		pc.replies = ["Yes"];
		await claudeCode(pc, neod, OPTIONS, SECOND).start();
		await pass(pc, HOLD);
		// the owner says No for the inner one in the app
		const [, project] = [...neod.answers.values()];
		Object.assign(project as object, { answer: "no", revision: 7 });
		pc.root = ROOT;
		pc.dir = DIR;
		pc.repo = null;
		const claude = claudeCode(pc, neod);
		await claude.start();
		pc.now += 1_000;
		append(
			pc,
			CURRENT,
			lines([
				typed("NO-INNER", {
					cwd: inner,
					timestamp: new Date(pc.now).toISOString(),
				}),
			]),
		);
		await claude.turn();
		await pass(pc, HOLD);
		expect(neod.bytes()).not.toContain("NO-INNER");
	});

	it("keeps what a command prints about a folder answered No", async () => {
		const pc = computer();
		const neod = new Neod();
		const other = `${HOME}/work/private-thing`;
		pc.root = other;
		pc.replies = ["No"];
		await claudeCode(pc, neod).start();
		pc.root = ROOT;
		pc.replies = [...YES_NEW];
		write(pc, CURRENT, "");
		const claude = claudeCode(pc, neod);
		await claude.start();
		pc.now += 1_000;
		const later = { timestamp: new Date(pc.now).toISOString() };
		append(
			pc,
			CURRENT,
			lines([
				use("a", "Bash", { command: `git -C ${other} diff` }, "m1", later),
				result("a", "x", { stdout: "NO-ABSOLUTE", stderr: "" }, later),
				use(
					"b",
					"Bash",
					{ command: "make -C ~/work/private-thing" },
					"m1",
					later,
				),
				result("b", "x", { stdout: "NO-TILDE", stderr: "" }, later),
				use("c", "Bash", { command: "make OK-OWN" }, "m1", later),
				result("c", "x", { stdout: "OK-PRINTED", stderr: "" }, later),
			]),
		);
		await claude.turn();
		await pass(pc, HOLD);
		expect(found(neod, ["OK-OWN", "OK-PRINTED"])).toHaveLength(2);
		expect(found(neod, ["NO-ABSOLUTE", "NO-TILDE"])).toEqual([]);
	});
});

describe("when neod says later, no, or that it cannot read a delivery", () => {
	for (const status of [429, 503] as const)
		it(`waits as long as ${status} says, for as long as it takes, and sends the same rows`, async () => {
			const { pc, neod, claude } = await run(YES_ALL);
			const before = neod.all().length;
			neod.busy = { status, retryAfter: 600 };
			append(pc, CURRENT, lines([typed("WHEN-LATER")]));
			await claude.turn();
			const tried = neod.sent.length;
			await claude.turn();
			await pass(pc, 500_000);
			expect(neod.sent.length).toBe(tried);
			await pass(pc, 3 * DAY);
			expect(neod.sent.length).toBeGreaterThan(tried + 100);
			expect(neod.sent.length).toBeLessThan(tried + 500);
			neod.busy = null;
			await pass(pc, 600_000);
			expect(neod.all()).toHaveLength(before + 1);
			expect(neod.known).toBe(0);
			expect(pc.toasts).toEqual([]);
		});

	for (const status of [401, 403])
		it(`says once to connect again after ${status}, and keeps its place`, async () => {
			const { pc, neod, claude } = await run(YES_NEW);
			neod.status = status;
			append(pc, CURRENT, lines([typed("KEPT-BACK")]));
			await claude.turn();
			await claude.turn();
			await pass(pc, DAY);
			expect(pc.toasts).toHaveLength(1);
			expect(pc.toasts[0]).toContain("Connect this computer again");
			// and how to take it off instead, with the one command
			expect(pc.toasts[0]).toContain("claude plugin marketplace remove neo-os");
			// the next session, connected again, sends what waited
			neod.status = undefined;
			await claudeCode(pc, neod).start();
			await pass(pc, 60_000);
			expect(neod.all().filter((r) => r.text === "KEPT-BACK")).toHaveLength(1);
		});

	it("leaves out a row neod would refuse before it is sent", () => {
		const good = { uuid: "u.1", at: 1, kind: "answer" as const, text: "a" };
		const read = { uuid: "u", at: 1, kind: "read" as const, text: "" };
		const left = {
			...good,
			kind: "command" as const,
			outputLeftOut: true as const,
		};
		for (const row of [good, read, { ...good, output: "o", file: "f" }, left]) {
			expect(sendable(row)).toBe(true);
			expect(MemoryRow.safeParse(row).success).toBe(true);
		}
		for (const change of [
			{ uuid: "a b" },
			{ uuid: "u".repeat(101) },
			{ at: -1 },
			{ at: 1.5 },
			{ kind: "thinking" },
			{ text: "" },
			{ text: "x".repeat(64_001) },
			{ output: "x".repeat(64_001) },
			{ file: "" },
			{ file: "x".repeat(4097) },
			{ lane: "" },
			{ lane: "x".repeat(101) },
			{ kind: "read", output: "o" },
			{ outputLeftOut: true },
			{ kind: "command", outputLeftOut: false },
		]) {
			const row = { ...good, ...change } as never;
			expect(sendable(row), JSON.stringify(change).slice(0, 60)).toBe(false);
			expect(MemoryRow.safeParse(row).success).toBe(false);
		}
	});

	it("skips the one row neod cannot read, and only that one", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		const before = neod.all().length;
		neod.poison = (r) => r.text === "POISON";
		append(
			pc,
			CURRENT,
			lines([
				...Array.from({ length: 300 }, (_, i) => answer(`GOOD-${i}`)),
				answer("POISON"),
				...Array.from({ length: 300 }, (_, i) => answer(`MORE-${i}`)),
			]),
		);
		await claude.turn();
		await pass(pc, 60_000);
		expect(neod.all()).toHaveLength(before + 600);
		// the cursor is past it: the next turn sends nothing of it again
		const count = neod.sent.filter((s) => s.url.endsWith("/rows")).length;
		await claude.turn();
		expect(neod.sent.filter((s) => s.url.endsWith("/rows"))).toHaveLength(
			count,
		);
	});

	it("skips no row when every delivery is refused", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		const before = neod.all().length;
		const fetch = neod.fetch.bind(neod);
		neod.fetch = async (url, init) =>
			url.endsWith("/rows")
				? { status: 400, ok: false, text: '{"error":"invalid"}' }
				: fetch(url, init);
		append(pc, CURRENT, lines([typed("HELD-ONE"), answer("HELD-TWO")]));
		await claude.turn();
		await pass(pc, 60_000);
		neod.fetch = fetch;
		await claude.turn();
		await pass(pc, 60_000);
		expect(neod.all()).toHaveLength(before + 2);
	});

	for (const [name, revision] of [
		["an older", 1],
		["the same", 2],
	] as const)
		it(`stays at its No when neod says Yes with ${name} revision`, async () => {
			const { pc, neod, claude } = await run(YES_NEW);
			pc.replies = ["No"];
			await claude.command();
			const [project] = [...neod.answers.values()];
			Object.assign(project as object, { answer: "yes", revision });
			const count = neod.paths().filter((p) => p === "rows").length;
			append(pc, CURRENT, lines([typed("STILL-NO")]));
			await claude.turn();
			await claudeCode(pc, neod).start();
			await pass(pc, 3_600_000);
			expect(neod.paths().filter((p) => p === "rows")).toHaveLength(count);
			expect(neod.bytes()).not.toContain("STILL-NO");
		});

	it("keeps its No when neod no longer knows the folder", async () => {
		const { pc, neod } = await run(["No"]);
		neod.answers.clear();
		await claudeCode(pc, neod).start();
		await pass(pc, 60_000);
		expect(pc.asked).toHaveLength(1);
		expect(neod.paths()).not.toContain("rows");
	});

	it("does not take a stop for more than the No chosen meanwhile", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		const fetch = neod.fetch.bind(neod);
		let cut = false;
		neod.fetch = async (url, init) => {
			if (url.endsWith("/rows")) {
				cut = true;
				pc.replies = ["No"];
				await claude.command();
				return {
					status: 200,
					ok: true,
					text: JSON.stringify({ stop: true, answer: "later" }),
				};
			}
			if (cut) throw new Error("away");
			return fetch(url, init);
		};
		append(pc, CURRENT, lines([typed("ONE-MORE")]));
		await claude.turn();
		const stored = () =>
			Object.values(JSON.parse(pc.store.get("projects")?.value ?? "{}"))[0] as {
				answer: string;
			};
		expect(stored().answer).toBe("no");
		// neod hears of it when it can
		neod.fetch = fetch;
		await claudeCode(pc, neod).start();
		await pass(pc, 3_600_000);
		expect(stored().answer).toBe("no");
		expect([...neod.answers.values()][0]?.answer).toBe("no");
	});
});

describe("when the memory part does nothing at all", () => {
	it("registers no hook without an address", () => {
		for (const options of [{}, { memory_token: TOKEN }]) {
			const claude = claudeCode(computer(), new Neod(), options);
			expect(claude.hooks, JSON.stringify(options)).toEqual([]);
		}
	});

	// the two hooks of `/neo-tool`, so that the neod command's call is answered here and never by the model
	it("registers nothing but the neod command's answer where the address is there and the access unusable", () => {
		for (const options of [
			{ memory_url: OPTIONS.memory_url },
			{ ...OPTIONS, memory_url: "http://neo-host.example.com" },
			{ ...OPTIONS, memory_url: "https://user:pw@neo-host.example.com" },
			{ ...OPTIONS, memory_url: "https://neo-host.example.com/?x=1" },
			{ ...OPTIONS, memory_url: "neo-host.example.com" },
			{ ...OPTIONS, memory_token: "with space" },
		]) {
			const claude = claudeCode(computer(), new Neod(), options);
			expect(
				claude.hooks.map((h) => h.event),
				JSON.stringify(options),
			).toEqual(["session.start", "command.run"]);
		}
	});

	for (const [name, change] of [
		["an organisation's data rule", { dataRules: ["hipaa"] }],
		["a data rule it does not know", { dataRules: ["something"] }],
		["no answer about data rules", { dataRules: undefined }],
		["an older Claude Code", { version: "2.1.300" }],
		[
			"certificates switched off",
			{ env: { HOME, NODE_TLS_REJECT_UNAUTHORIZED: "0" } },
		],
	] as const)
		it(`asks and sends nothing with ${name}`, async () => {
			const { pc, neod } = await run(YES_ALL, change);
			expect(neod.sent).toEqual([]);
			expect(pc.asked).toEqual([]);
			expect(pc.toasts).toEqual([]);
		});

	it("asks once Claude Code knows that no data rule applies", async () => {
		const pc = setup(YES_NEW);
		pc.dataRules = undefined;
		const neod = new Neod();
		const claude = claudeCode(pc, neod);
		await claude.start();
		expect(pc.asked).toEqual([]);
		pc.dataRules = [];
		await pass(pc, 10_000);
		expect(pc.asked.length).toBeGreaterThan(0);
	});

	it("still asks when Claude Code learns it late", async () => {
		const pc = setup(YES_NEW);
		pc.dataRules = undefined;
		const neod = new Neod();
		await claudeCode(pc, neod).start();
		await pass(pc, 600_000);
		expect(neod.sent).toEqual([]);
		pc.dataRules = [];
		await pass(pc, 70_000);
		expect(pc.asked.length).toBeGreaterThan(0);
	});

	it("stops sending when a data rule appears", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		const count = neod.sent.length;
		pc.dataRules = ["zdr"];
		append(pc, CURRENT, lines([typed("LATER-ON")]));
		await claude.turn();
		await pass(pc, 3_600_000);
		expect(neod.sent.length).toBe(count);
	});

	it("asks nothing where nobody can answer, and records no folder", async () => {
		const { pc, neod } = await run(YES_ALL, { interactive: false });
		expect(pc.asked).toEqual([]);
		expect(neod.sent).toEqual([]);
	});

	it("still sends an approved folder where nobody can answer", async () => {
		const { pc, neod } = await run(YES_NEW);
		append(pc, CURRENT, lines([typed("FROM-A-SCRIPT")]));
		pc.interactive = false;
		const headless = claudeCode(pc, neod);
		await headless.start();
		await pass(pc, 60_000);
		expect(pc.asked).toHaveLength(2);
		expect(neod.bytes()).toContain("FROM-A-SCRIPT");
	});

	it("names no folder inside an approved one that only a script was started in, until someone is there", async () => {
		const { pc, neod } = await run(YES_NEW);
		const sub = `${ROOT}/tools-KIWI`;
		pc.root = sub;
		pc.dir = `${DIR}-tools-KIWI`;
		pc.interactive = false;
		write(
			pc,
			`${pc.dir}/${SECOND}.jsonl`,
			lines([typed("NO-IN-SUB", { cwd: sub })]),
		);
		await claudeCode(pc, neod, OPTIONS, SECOND).start();
		await pass(pc, 70_000);
		expect(neod.bytes()).not.toContain("KIWI");
		expect(neod.bytes()).not.toContain("NO-IN-SUB");

		pc.interactive = true;
		pc.replies = [];
		const claude = claudeCode(pc, neod);
		await claude.start();
		await claude.turn();
		await pass(pc, 70_000);
		expect(pc.asked.length).toBeGreaterThan(2);
		expect(neod.bytes()).toContain("tools-KIWI");
	});
});

describe("how it asks", () => {
	it("shows the approved words", async () => {
		const { pc } = await run(YES_ALL);
		expect(pc.commands).toEqual(["neo-tool", "neo-memory", "neo-remember"]);
		const [first, older] = pc.asked;
		expect(first?.options).toEqual([
			"Yes",
			"Only facts, no full conversation",
			"No",
			"Ask later",
		]);
		for (const words of [
			"Remember this project in neod?",
			"~/work/garden-planner · not a repository",
			"neod is your own server. It would keep this project’s conversations so that you can search them later.",
			"Until you answer, neod only knows the folder’s name.",
			"Work projects may have rules against storing them privately.",
			"Yes: Messages, answers, commands and file changes. Files only read: the name. Commands that reach another folder: the program’s name. Known secrets and what .env and key files hold are cut here first; this finds much, not everything. With “Draw facts” on in neod, they also go to Anthropic. Also token counts, limits, commits and pull requests.",
			"Only facts, no full conversation: neod draws short facts from each session with your Assistant key, then deletes the conversation, and keeps numbers about the work (tokens, limits, commits, pull request numbers). Nothing is sent before “Draw facts” is on in neod.",
			"No: No conversation from this project is sent.",
			"Ask later: Asked again next time.",
		])
			expect(first?.question).toContain(words);
		expect(older?.options).toEqual([
			"Yes, send these 2 sessions",
			"No, only from now on",
		]);
		for (const words of [
			"Send the older sessions too?",
			"There are 2 older sessions of this project on this computer.",
			"15 December 2026",
			"Yes, send these 2 sessions: In the background. Secrets are removed the same way.",
			"No, only from now on: They stay on this computer.",
		])
			expect(older?.question).toContain(words);
		expect(pc.logs.join(" ")).toContain(
			"Sending 2 older sessions in the background.",
		);
	});

	it("asks once per project, and again next time after Ask later", async () => {
		for (const [reply, again] of [
			["Ask later", 2],
			["No", 1],
			["Only facts, no full conversation", 1],
		] as const) {
			const { pc, neod } = await run([reply]);
			await claudeCode(pc, neod).start();
			expect(pc.asked, reply).toHaveLength(again);
		}
		const { pc, neod } = await run(YES_NEW);
		await claudeCode(pc, neod).start();
		expect(pc.asked).toHaveLength(2);
	});

	it("puts typed text back and takes it for no answer", async () => {
		const { pc, neod } = await run(["fix the login bug"]);
		expect(pc.filled).toEqual(["fix the login bug"]);
		expect(neod.paths()).not.toContain("answer");
		expect(neod.bytes()).not.toContain("fix the login bug");
	});

	it("does not take an answer that came faster than anyone reads", async () => {
		const { neod } = await run([{ quick: "Yes" }]);
		expect(neod.paths()).not.toContain("answer");
		expect(neod.paths()).not.toContain("rows");
	});

	it("waits until the prompt box is empty", async () => {
		const pc = setup(YES_NEW);
		pc.draft = "fix th";
		const neod = new Neod();
		await claudeCode(pc, neod).start();
		await pass(pc, 10_000);
		expect(pc.asked).toEqual([]);
		pc.draft = "";
		await pass(pc, 10_000);
		expect(pc.asked.length).toBeGreaterThan(0);
	});

	it("takes the answer the app gave, and asks only about older sessions", async () => {
		const pc = setup(["No, only from now on"]);
		const neod = new Neod();
		const fetch = neod.fetch.bind(neod);
		neod.fetch = async (url, init) => {
			if (neod.sent.length === 0) {
				const { folders } = JSON.parse(init.body as string);
				neod.answers.set(folders[0].localId, {
					answer: "yes",
					older: null,
					revision: 1,
				});
			}
			return fetch(url, init);
		};
		await claudeCode(pc, neod).start();
		await pass(pc, 60_000);
		expect(pc.asked.map((a) => a.options[1])).toEqual(["No, only from now on"]);
		expect(neod.bytes()).toContain("OK-MESSAGE");
		expect(neod.bytes()).toContain('"folder":"~/work/garden-planner"');
		expect(neod.bytes()).not.toContain("OLD-ONE");
	});

	it("asks while neod is away and tells it later", async () => {
		const pc = setup(YES_NEW);
		const neod = new Neod();
		neod.away = true;
		await claudeCode(pc, neod).start();
		await pass(pc, 10_000);
		expect(pc.asked).toHaveLength(2);
		neod.away = false;
		await pass(pc, 3_600_000);
		expect(neod.paths()).toContain("answer");
		expect(neod.bytes()).toContain("OK-MESSAGE");
	});

	it("keeps a No of the app over a Yes it has not heard yet", async () => {
		const pc = setup(YES_NEW);
		const neod = new Neod();
		let folder = "";
		const fetch = neod.fetch.bind(neod);
		neod.fetch = async (url, init) => {
			if (url.endsWith("/hello"))
				folder = JSON.parse(init.body as string).folders[0].localId;
			if (url.endsWith("/answer")) throw new Error("away");
			return fetch(url, init);
		};
		const claude = claudeCode(pc, neod);
		await claude.start();
		neod.answers.set(folder, { answer: "no", older: null, revision: 5 });
		neod.fetch = fetch;
		await claude.turn();
		await pass(pc, 3_600_000);
		expect(neod.paths()).not.toContain("answer");
		expect(neod.paths()).not.toContain("rows");
	});
});

describe("repositories", () => {
	const repo = {
		root: ROOT,
		remote: "git@git.example.com:owner/garden.git",
	};

	it("sends the address without a sign-in with a Yes, and only then", async () => {
		const { neod, pc } = await run(YES_NEW, { repo });
		expect(pc.asked[0]?.question).toContain("git.example.com/owner/garden");
		const hello = JSON.parse(neod.sent[0]?.body ?? "{}");
		expect(hello.folders[0].name).toBe("garden");
		expect(neod.sent[0]?.body).not.toContain("example.com/owner");
		expect(neod.bytes()).toContain(
			'"repository":"https://git.example.com/owner/garden"',
		);
	});

	it("does not take a repository around the home folder for the project", async () => {
		const { neod } = await run(["No"], {
			repo: { root: HOME, remote: "git@git.example.com:owner/dotfiles.git" },
		});
		expect(JSON.parse(neod.sent[0]?.body ?? "{}").folders[0].name).toBe(
			"garden-planner",
		);
	});

	it("writes the home folder as ~ in a title too", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		pc.now += 1_000;
		write(
			pc,
			`${DIR}/${SECOND}.jsonl`,
			lines([
				typed(`look at ${HOME}/work/garden-planner/x`, {
					timestamp: new Date(pc.now).toISOString(),
				}),
			]),
		);
		await claude.turn();
		const titled = neod.sent
			.filter((s) => s.url.endsWith("/rows"))
			.map((s) => JSON.parse(s.body))
			.find((b) => b.session === SECOND);
		expect(titled.title).toBe("look at ~ work garden-planner x");
	});

	it("never names the home folder after the person", async () => {
		const { neod } = await run([], { root: HOME });
		expect(JSON.parse(neod.sent[0]?.body ?? "{}").folders[0].name).toBe(
			"home folder",
		);
	});
});

describe("sending", () => {
	it("sends a transcript that was written anew from the front", async () => {
		const { pc, neod, claude } = await run(YES_ALL);
		write(pc, CURRENT, lines([typed("FIRST words")]));
		await claude.turn();
		await pass(pc, 70_000);
		expect(neod.bytes()).toContain("FIRST words");
		// longer than before, so that only its content tells that it is another one
		const words = "the second wording, which takes more room than the first";
		write(pc, CURRENT, lines([typed(words)]));
		await claude.turn();
		await pass(pc, 70_000);
		expect(neod.bytes()).toContain(words);
	});

	it("keeps no piece of a conversation to know where it is in a file", async () => {
		const { pc, neod, claude } = await run(YES_ALL);
		write(pc, CURRENT, lines([typed("UNSAID-ELSEWHERE")]));
		await claude.turn();
		await pass(pc, 70_000);
		expect(neod.bytes()).toContain("UNSAID-ELSEWHERE");
		const cursors = [...pc.store].filter(([key]) => key.startsWith("c:"));
		expect(cursors.length).toBeGreaterThan(0);
		for (const [, kept] of cursors)
			expect(JSON.parse(kept.value).tail).toMatch(
				/^\d+:(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/,
			);
	});

	it("uses the token over HTTPS, follows no redirect and gives up in time", async () => {
		const { neod } = await run(YES_NEW);
		for (const sent of neod.sent) {
			expect(sent.url).toMatch(
				/^https:\/\/neo-host\.example\.com\/api\/memory\/device\/(hello|answer|rows)$/,
			);
			expect(sent.headers).toEqual({
				authorization: `Bearer ${TOKEN}`,
				"content-type": "application/json",
			});
			expect(sent.init).toMatchObject({ method: "POST", redirect: "manual" });
			expect(sent.init.timeoutMs).toBeGreaterThan(0);
			expect(Object.keys(sent.init).sort()).toEqual([
				"body",
				"headers",
				"method",
				"redirect",
				"timeoutMs",
			]);
		}
	});

	it("says once that neod refused the token, and stops", async () => {
		const pc = setup(YES_NEW);
		const neod = new Neod();
		neod.status = 401;
		const claude = claudeCode(pc, neod);
		await claude.start();
		await pass(pc, 10_000);
		await claude.turn();
		await claude.turn();
		await pass(pc, 3_600_000);
		expect(pc.toasts).toHaveLength(1);
		expect(neod.paths()).not.toContain("rows");
		// asked, it says the same again and puts no question
		const asked = pc.asked.length;
		expect((await claude.command()).text).toBe(pc.toasts[0]);
		expect(pc.asked).toHaveLength(asked);
		expect(pc.toasts).toHaveLength(1);
	});

	it("loses and doubles nothing while neod is away", async () => {
		const { pc, neod, claude } = await run(YES_ALL);
		const before = neod.all().length;
		neod.away = true;
		for (let i = 0; i < 3; i++) {
			append(pc, CURRENT, lines([typed(`AWAY-${i}`)]));
			await claude.turn();
		}
		await pass(pc, 7 * DAY);
		neod.away = false;
		await pass(pc, 3_600_000);
		expect(neod.all()).toHaveLength(before + 3);
		expect(neod.known).toBe(0);
		expect(pc.toasts).toEqual([]);
	});

	it("sends again what neod took without being able to say so", async () => {
		const pc = setup(YES_NEW);
		const neod = new Neod();
		let once = true;
		neod.onRows = () => {
			neod.lose = once;
			once = false;
		};
		await claudeCode(pc, neod).start();
		await pass(pc, 3_600_000);
		expect(neod.known).toBeGreaterThan(0);
		expect(neod.bytes()).toContain("OK-LAST-ANSWER");
		const rows = neod.all();
		expect(new Set(rows.map((r) => r.uuid)).size).toBe(rows.length);
	});

	it("starts again from the front when a file gets shorter", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		const text = new TextDecoder().decode(pc.files.get(CURRENT)?.bytes);
		write(pc, CURRENT, `${text.split("\n").slice(0, 16).join("\n")}\n`);
		append(pc, CURRENT, lines([typed("SHORTER")]));
		await claude.turn();
		expect(neod.bytes()).toContain("SHORTER");
		expect(neod.known).toBeGreaterThan(0);
	});

	it("waits for a whole line and for the result of a command", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		const call = use("t50", "Bash", { command: "make slow" }, "msg_9");
		const done = result("t50", "SLOW-OUTPUT", {
			stdout: "SLOW-OUTPUT",
			stderr: "",
		});
		append(pc, CURRENT, lines([call]));
		await claude.turn();
		expect(neod.bytes()).not.toContain("make slow");
		const line = lines([done]);
		append(pc, CURRENT, line.slice(0, 20));
		await claude.turn();
		expect(neod.bytes()).not.toContain("make slow");
		append(pc, CURRENT, line.slice(20));
		await claude.turn();
		const rows = neod.all().filter((r) => r.text === "make slow");
		expect(rows).toEqual([
			expect.objectContaining({ output: "SLOW-OUTPUT", uuid: call.uuid }),
		]);
	});

	it("sends a command without output when no result will come", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		append(
			pc,
			CURRENT,
			lines([
				use("t51", "Bash", { command: "make interrupted" }, "msg_9"),
				typed("never mind"),
			]),
		);
		await claude.turn();
		expect(neod.bytes()).toContain("make interrupted");
	});

	it("closes a delivery before 500 rows and before 2 MiB", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		const big = `${"ü ".repeat(31_000)}END`;
		append(
			pc,
			CURRENT,
			lines([
				...Array.from({ length: 1100 }, (_, i) => answer(`ROW-${i}`)),
				...Array.from({ length: 40 }, (_, i) => answer(`${i} ${big}`)),
				typed(`START ${"x y ".repeat(40_000)} END`),
			]),
		);
		await claude.turn();
		await pass(pc, 60_000);
		expect(neod.refused).toEqual([]);
		for (const sent of neod.sent)
			expect(new TextEncoder().encode(sent.body).length).toBeLessThan(
				2 * 1024 * 1024,
			);
		expect(neod.all().filter((r) => r.text.startsWith("ROW-"))).toHaveLength(
			1100,
		);
		expect(neod.all().at(-1)?.cut).toBe(true);
		const last = JSON.parse(neod.sent.at(-1)?.body ?? "{}");
		expect(last.waiting).toBe(0);
	});

	it("reads a file larger than one read and a line longer than one", async () => {
		const { pc, neod, claude } = await run(YES_NEW);
		const filler = "z".repeat(300_000);
		append(
			pc,
			CURRENT,
			lines([
				...Array.from({ length: 30 }, () =>
					row("attachment", { attachment: { type: "file", content: filler } }),
				),
				row("attachment", {
					attachment: { type: "file", content: "y".repeat(9_000_000) },
				}),
				typed("AFTER-THE-BIG-ONES"),
			]),
		);
		await claude.turn();
		await pass(pc, 60_000);
		expect(neod.bytes()).toContain("AFTER-THE-BIG-ONES");
	});

	it("lets one process send at a time", async () => {
		const pc = setup([...YES_NEW]);
		const neod = new Neod();
		let sending = 0;
		let most = 0;
		neod.onRows = async () => {
			most = Math.max(most, ++sending);
			await settle();
			sending--;
		};
		const one = claudeCode(pc, neod);
		await one.start();
		await pass(pc, 60_000);
		const two = claudeCode(pc, neod);
		await two.start();
		append(
			pc,
			CURRENT,
			lines(Array.from({ length: 1200 }, (_, i) => answer(`BOTH-${i}`))),
		);
		await Promise.all([
			one.emit("turn.complete", { turnId: "a" }),
			two.emit("turn.complete", { turnId: "b" }),
		]);
		await pass(pc, 3_600_000);
		expect(most).toBe(1);
		expect(neod.known).toBe(0);
		expect(neod.all().filter((r) => r.text.startsWith("BOTH-"))).toHaveLength(
			1200,
		);
	});

	it("never stops or slows a turn", async () => {
		const pc = setup(YES_NEW);
		const neod = new Neod();
		neod.fetch = () => new Promise(() => {});
		const claude = claudeCode(pc, neod);
		const done: string[] = [];
		await claude.emit("session.start", {
			cwd: ROOT,
			surface: "terminal",
			isInteractive: true,
		});
		done.push("start");
		await claude.emit("turn.complete", { turnId: "t" });
		done.push("turn");
		expect(done).toEqual(["start", "turn"]);
	});
});

/** The answers neod was told, in order. */
const told = (neod: Neod) =>
	neod.sent
		.filter((s) => s.url.endsWith("/answer"))
		.map((s) => JSON.parse(s.body));

describe("a Yes takes effect a minute after the last question", () => {
	/** neod has seen the folder's name and nothing else. */
	const heldBack = (neod: Neod) => {
		expect(told(neod)).toEqual([]);
		expect(neod.paths().every((path) => path === "hello")).toBe(true);
		onlyNames(neod);
	};
	const started = async (replies: unknown[]) => {
		const pc = setup(replies);
		const neod = new Neod();
		const claude = claudeCode(pc, neod);
		await claude.start();
		return { pc, neod, claude };
	};

	it("and then sends what was written in that minute too", async () => {
		const { pc, neod, claude } = await started(YES_NEW);
		expect(pc.logs).toContain(QUIET);
		await pass(pc, 50_000);
		append(
			pc,
			CURRENT,
			lines([
				typed("IN-THE-MINUTE", { timestamp: new Date(pc.now).toISOString() }),
			]),
		);
		await claude.turn();
		heldBack(neod);
		expect(pc.logs).not.toContain("✓ neod remembers this project from now on.");
		await pass(pc, 10_000);
		expect(told(neod)).toMatchObject([{ answer: "yes", older: false }]);
		expect(neod.bytes()).toContain("IN-THE-MINUTE");
		expect(neod.bytes()).toContain("OK-MESSAGE");
		expect(pc.logs).toContain("✓ neod remembers this project from now on.");
	});

	it("as Only facts does", async () => {
		const { pc, neod } = await started(["Only facts, no full conversation"]);
		expect(pc.logs).toContain(QUIET);
		await pass(pc, HOLD - 1_000);
		heldBack(neod);
		await pass(pc, 1_000);
		expect(told(neod)).toMatchObject([
			{ answer: "facts", folder: "~/work/garden-planner" },
		]);
	});

	it("while No and Ask later work at once", async () => {
		for (const [reply, answer] of [
			["No", "no"],
			["Ask later", "later"],
		] as const) {
			const { pc, neod } = await started([reply]);
			expect(told(neod)).toMatchObject([{ answer }]);
			expect(pc.logs).not.toContain(QUIET);
		}
	});

	it("counted from the older question, while which nothing takes effect", async () => {
		const { pc, neod } = await started([
			"Yes",
			{ wait: 300_000, pick: "Yes, send these 2 sessions" },
		]);
		await pass(pc, 299_000);
		heldBack(neod);
		await pass(pc, 1_000);
		await pass(pc, HOLD - 1_000);
		heldBack(neod);
		await pass(pc, 2_000);
		expect(told(neod)).toMatchObject([{ answer: "yes", older: true }]);
		expect(neod.bytes()).toContain("OLD-ONE");
	});

	it("and /neo-memory undoes it, leaving the name with Ask later", async () => {
		const { pc, neod, claude } = await started(YES_ALL);
		await pass(pc, 10_000);
		// the question shown again stays open: the command alone undoes
		await claude.command();
		await pass(pc, 3_600_000);
		expect(told(neod).map((a) => Object.keys(a))).toEqual([
			["v", "localId", "name", "answer"],
		]);
		expect(told(neod)[0]?.answer).toBe("later");
		expect(neod.paths()).not.toContain("rows");
		onlyNames(neod);
		// and asked again next time, as after Ask later
		const asked = pc.asked.length;
		await claudeCode(pc, neod).start();
		expect(pc.asked).toHaveLength(asked + 1);
		expect(pc.asked.at(-1)?.question).toContain(
			"Remember this project in neod?",
		);
	});

	it("so that a No chosen in the minute is the only answer neod hears", async () => {
		const { pc, neod, claude } = await started(YES_NEW);
		pc.replies = ["No"];
		await claude.command();
		await pass(pc, 3_600_000);
		expect(told(neod).map((a) => a.answer)).toEqual(["no"]);
		expect(neod.paths()).not.toContain("rows");
	});

	it("also for the older sessions of a Yes that is in effect already", async () => {
		const pc = setup(["Yes, send these 2 sessions"]);
		const neod = new Neod();
		const fetch = neod.fetch.bind(neod);
		neod.fetch = async (url, init) => {
			if (neod.sent.length === 0) {
				const { folders } = JSON.parse(init.body as string);
				neod.answers.set(folders[0].localId, {
					answer: "yes",
					older: null,
					revision: 1,
				});
			}
			return fetch(url, init);
		};
		const claude = claudeCode(pc, neod);
		await claude.start();
		await claude.command();
		await pass(pc, 3_600_000);
		expect(found(neod, ["OLD-ONE", "OLD-TWO"])).toEqual([]);
		expect(told(neod).some((a) => a.older === true)).toBe(false);
		expect(neod.bytes()).toContain("OK-MESSAGE");
	});

	it("for every session of the computer, and a later one sends it", async () => {
		const { pc, neod } = await started(YES_NEW);
		// the first session ends
		pc.timers = [];
		const two = claudeCode(pc, neod, OPTIONS, SECOND);
		await two.start();
		await two.turn();
		heldBack(neod);
		pc.now += HOLD;
		await two.turn();
		expect(neod.bytes()).toContain("OK-MESSAGE");
	});

	it("also when neod says Yes in the meantime", async () => {
		const { pc, neod, claude } = await started(YES_NEW);
		neod.decide("yes");
		await claude.turn();
		expect(neod.paths()).not.toContain("rows");
		await pass(pc, HOLD);
		await claude.turn();
		expect(neod.bytes()).toContain("OK-MESSAGE");
	});

	it("unless neod says No in the meantime", async () => {
		const { pc, neod, claude } = await started(YES_NEW);
		neod.decide("no");
		await pass(pc, HOLD);
		await claude.turn();
		await pass(pc, 3_600_000);
		expect(told(neod)).toEqual([]);
		expect(neod.paths()).not.toContain("rows");
	});
});

describe("/neo-memory says why nothing is sent", () => {
	for (const [change, words] of [
		[
			{ dataRules: ["hipaa"] },
			"Claude Code reports data rules of an organisation: nothing is sent.",
		],
		[
			{ dataRules: undefined },
			"Claude Code has not said yet whether data rules apply: nothing is sent for now.",
		],
		[
			{ env: { HOME, NODE_TLS_REJECT_UNAUTHORIZED: "0" } },
			"NODE_TLS_REJECT_UNAUTHORIZED is 0, so certificates are not checked: nothing is sent.",
		],
	] as const)
		it(words, async () => {
			const pc = Object.assign(setup(), change);
			const neod = new Neod();
			const claude = claudeCode(pc, neod);
			await claude.start();
			expect((await claude.command()).text).toBe(words);
			expect(neod.sent).toEqual([]);
		});
});

describe("which folders are named to neod", () => {
	const path = (name: string) => `${HOME}/work/${name}`;
	const dirOf = (name: string) => `${HOME}/.claude/projects/-work-${name}`;

	it("the open one, those with a Yes and rows waiting, and a No once", async () => {
		const pc = computer();
		const neod = new Neod();
		const open = async (name: string, replies: string[], minute = true) => {
			pc.root = path(name);
			pc.dir = dirOf(name);
			pc.replies = [...replies];
			const file = `${pc.dir}/${SESSION}.jsonl`;
			if (!pc.files.has(file)) write(pc, file, "");
			const claude = claudeCode(pc, neod);
			await claude.start();
			if (minute) await pass(pc, HOLD);
			return claude;
		};
		const grows = (name: string) =>
			append(
				pc,
				`${dirOf(name)}/${SESSION}.jsonl`,
				lines([
					typed(`SAID-IN-${name}`, {
						cwd: path(name),
						timestamp: new Date(pc.now).toISOString(),
					}),
				]),
			);
		const idOf = (name: string) =>
			neod.sent
				.filter((s) => s.url.endsWith("/hello"))
				.flatMap((s) => JSON.parse(s.body).folders)
				.find((f) => f.name === name).localId as string;
		const named = (from: number) =>
			neod.sent
				.slice(from)
				.filter((s) => s.url.endsWith("/hello"))
				.map((s) =>
					JSON.parse(s.body)
						.folders.map((f: { name: string }) => f.name)
						.sort(),
				);

		await open("yes-waiting", ["Yes"]);
		await open("yes-sent", ["Yes"]);
		await open("yes-but-app-no", ["Yes"]);
		await open("no-told", ["No"]);
		await open("later", ["Ask later"]);
		await open("facts", ["Only facts, no full conversation"]);
		await open("unanswered", []);
		await open("yes-just-now", ["Yes"], false);
		pc.timers = [];
		neod.away = true;
		await open("no-untold", ["No"], false);
		pc.timers = [];
		neod.away = false;
		for (const name of ["yes-waiting", "yes-but-app-no", "yes-just-now"])
			grows(name);
		const project = neod.project(idOf("yes-but-app-no"));
		project.answer = "no";
		project.revision++;

		let from = neod.sent.length;
		const claude = await open("open-one", [], false);
		expect(named(from)[0]).toEqual([
			"no-untold",
			"open-one",
			"yes-but-app-no",
			"yes-waiting",
		]);
		expect(told(neod).at(-1)).toMatchObject({
			name: "no-untold",
			answer: "no",
		});
		expect(found(neod, ["SAID-IN-yes-waiting"])).toHaveLength(1);
		expect(
			found(neod, ["SAID-IN-yes-but-app-no", "SAID-IN-yes-just-now"]),
		).toEqual([]);
		from = neod.sent.length;
		await claude.turn();
		expect(named(from)).toEqual([["open-one"]]);
		// opened again, a folder neod has the No of is named no more: the question says neod knows the name until it is
		// answered, and nothing after
		pc.timers = [];
		from = neod.sent.length;
		await open("no-told", [], false);
		expect(named(from).length).toBeGreaterThan(0);
		expect(named(from).flat()).toEqual([]);
	});
});

describe("an Only facts folder", () => {
	const ONLY = "Only facts, no full conversation";
	const written = (
		pc: ReturnType<typeof computer>,
		text: string,
		extra = {},
	) => {
		pc.now += 1_000;
		append(
			pc,
			CURRENT,
			lines([
				typed(text, { timestamp: new Date(pc.now).toISOString(), ...extra }),
			]),
		);
	};
	const texts = (neod: Neod) => neod.all().map((r) => r.text);

	/** A folder answered Only facts, its minute over, with rows written before. */
	async function onlyFacts(take: boolean) {
		const pc = setup([ONLY]);
		const neod = new Neod();
		neod.drawing = take;
		const claude = claudeCode(pc, neod);
		await claude.start();
		await pass(pc, HOLD);
		return { pc, neod, claude };
	}

	it("sends nothing while neod does not take, and keeps its place", async () => {
		const { pc, neod, claude } = await onlyFacts(false);
		written(pc, "WHILE-NOT-TAKING");
		await claude.turn();
		await pass(pc, HOLD);
		expect(neod.paths()).not.toContain("rows");
		expect(
			[...pc.store.keys()].filter((key) => String(key).startsWith("c:")),
		).toEqual([]);
	});

	it("sends nothing from before the first take, and asks about no older session", async () => {
		const { pc, neod, claude } = await onlyFacts(false);
		written(pc, "BEFORE-THE-TAKE");
		pc.now += 1_000;
		neod.drawing = true;
		await claude.turn();
		written(pc, "AFTER-THE-TAKE");
		await claude.turn();
		await pass(pc, HOLD);
		expect(texts(neod)).toEqual(["AFTER-THE-TAKE"]);
		expect(neod.all()[0]).toMatchObject({ typed: true });
		expect(found(neod, ["OLD-ONE", "OLD-TWO", "BEFORE-THE-TAKE"])).toEqual([]);
		expect(pc.asked).toHaveLength(1);
		expect(told(neod).every((a) => a.older === undefined)).toBe(true);
	});

	it("keeps what it has to send while neod cannot draw, and sends it afterwards", async () => {
		const { pc, neod, claude } = await onlyFacts(true);
		written(pc, "FIRST");
		await claude.turn();
		neod.drawing = false;
		written(pc, "WHILE-IT-COULD-NOT");
		await claude.turn();
		await pass(pc, HOLD);
		expect(texts(neod)).toEqual(["FIRST"]);
		neod.drawing = true;
		await claude.turn();
		expect(texts(neod)).toEqual(["FIRST", "WHILE-IT-COULD-NOT"]);
	});

	it("stays Only facts when neod stops a delivery", async () => {
		const { pc, neod, claude } = await onlyFacts(true);
		neod.onRows = () => {
			neod.drawing = false;
			neod.onRows = undefined;
		};
		written(pc, "STOPPED");
		await claude.turn();
		expect(texts(neod)).toEqual([]);
		neod.drawing = true;
		await claude.turn();
		expect(texts(neod)).toEqual(["STOPPED"]);
		expect(told(neod).map((a) => a.answer)).toEqual(["facts"]);
	});

	it("goes on from the next take after a No in between, without what was written then", async () => {
		const { pc, neod, claude } = await onlyFacts(true);
		neod.decide("no");
		await claude.turn();
		written(pc, "UNDER-THE-NO");
		neod.decide("facts");
		pc.now += 1_000;
		await claude.turn();
		written(pc, "AFTER-IT");
		await claude.turn();
		await pass(pc, HOLD);
		expect(texts(neod)).toEqual(["AFTER-IT"]);
	});

	it("sends nothing written while there was a No that the computer never heard of", async () => {
		const { pc, neod, claude } = await onlyFacts(true);
		neod.decide("no");
		pc.now += 1_000;
		written(pc, "UNDER-THE-NO");
		pc.now += 1_000;
		neod.decide("facts");
		pc.now += 1_000;
		await claude.turn();
		written(pc, "AFTER-IT");
		await claude.turn();
		await pass(pc, HOLD);
		expect(texts(neod)).toEqual(["AFTER-IT"]);
	});

	it("goes for its own project, never along with a project answered Yes that holds it", async () => {
		const pc = computer();
		const neod = new Neod();
		neod.drawing = true;
		const inner = `${ROOT}/vendor/inner`;
		write(pc, `${inner}/.git/HEAD`, "ref: x");
		write(pc, CURRENT, "");
		pc.replies = [...YES_NEW];
		await claudeCode(pc, neod).start();
		await pass(pc, HOLD);
		pc.root = inner;
		pc.dir = `${DIR}-vendor-inner`;
		pc.repo = { root: inner, remote: "https://example.com/owner/inner" };
		pc.replies = [ONLY];
		await claudeCode(pc, neod, OPTIONS, SECOND).start();
		await pass(pc, HOLD);
		pc.root = ROOT;
		pc.dir = DIR;
		pc.repo = null;
		const claude = claudeCode(pc, neod);
		await claude.start();
		written(pc, "NO-FROM-THE-INNER-ONE", { cwd: inner });
		written(pc, "OK-OUTER");
		await claude.turn();
		await pass(pc, HOLD);
		// under which folder's answer each text left
		const under = (text: string) =>
			neod.sent
				.filter((s) => s.url.endsWith("/rows") && s.body.includes(text))
				.map((s) => neod.answers.get(JSON.parse(s.body).localId)?.answer);
		expect(under("OK-OUTER")).toEqual(["yes"]);
		// neod keeps facts only of what comes in under this one
		expect(under("NO-FROM-THE-INNER-ONE")).toEqual(["facts"]);
	});
});

describe("what a command or a change reaches outside the project", () => {
	const CUSTOMER = `${HOME}/work/customer`;

	/** What neod gets of these rows, written in a project with a Yes, beside a folder answered No. */
	async function sent(rows: (at: object) => unknown[]) {
		const pc = computer();
		const neod = new Neod();
		pc.root = `${HOME}/work/private-thing`;
		pc.replies = ["No"];
		await claudeCode(pc, neod).start();
		pc.root = ROOT;
		pc.replies = [...YES_NEW];
		pc.links.set(`${ROOT}/link/NO-LINKED`, `${CUSTOMER}/NO-LINKED`);
		write(pc, CURRENT, "");
		const claude = claudeCode(pc, neod);
		await claude.start();
		pc.now += 1_000;
		append(
			pc,
			CURRENT,
			lines(rows({ timestamp: new Date(pc.now).toISOString() })),
		);
		await claude.turn();
		await pass(pc, HOLD);
		return {
			neod,
			rows: neod.all().map(({ kind, text, file, output }) => ({
				kind,
				text,
				...(file === undefined ? {} : { file }),
				...(output === undefined ? {} : { output }),
			})),
		};
	}

	let call = 0;
	const tool = (name: string, input: object, at: object) =>
		use(`o${++call}`, name, input, "m1", at);
	const bash = (command: string, printed: string, at: object) => {
		const id = `b${++call}`;
		return [
			use(id, "Bash", { command }, "m1", at),
			result(id, printed, { stdout: printed, stderr: "" }, at),
		];
	};

	it("leaves of such a command the program's name", async () => {
		const commands = [
			["cd ../customer && head -5 NO-PLAN", "head"],
			["git -C ../customer log NO-ARG", "git"],
			["yarn --cwd ~/work/customer NO-ARG", "yarn"],
			["npm --prefix=../../NO-UP run NO-ARG", "npm"],
			["make -C $HOME/work/customer NO-ARG", "make"],
			["ls ~", "ls"],
			["ls /", "ls"],
			[`grep -r NO-ARG ${CUSTOMER}`, "grep"],
			["cat ../customer/NO-FILE", "cat"],
			["cat link/NO-LINKED", "cat"],
			["cd ~/work/private-thing && make NO-ARG", "make"],
			[`python3 -c "print(open('../customer/NO-FILE').read())"`, "python3"],
			["cp ../customer/NO-FILE .", "cp"],
		] as const;
		const { neod, rows } = await sent((at) =>
			commands.flatMap(([command], i) => bash(command, `NO-OUTPUT-${i}`, at)),
		);
		expect(rows).toEqual(
			commands.map(([, text]) => ({ kind: "command", text })),
		);
		expect(neod.all().every((r) => r.outputLeftOut === true)).toBe(true);
		expect(neod.bytes()).not.toMatch(/NO-|customer|private-thing"?[/ ]/);
	});

	it("also of one typed with !", async () => {
		const { neod, rows } = await sent((at) => {
			const bang = typed("<bash-input>wc -l ../customer/NO-FILE</bash-input>", {
				origin: undefined,
				...at,
			});
			return [
				bang,
				typed("<bash-stdout>NO-OUT</bash-stdout>", {
					origin: undefined,
					parentUuid: bang.uuid,
					...at,
				}),
			];
		});
		expect(rows).toEqual([{ kind: "command", text: "wc" }]);
		expect(neod.bytes()).not.toContain("NO-");
	});

	it("counts as outside what it cannot tell for certain: the program's name only", async () => {
		const { rows, neod } = await sent((at) => [
			...bash("wc -c $OK_NOTES", "NO-VARIABLE", at),
			...bash("wc -c $(cat OK-list)", "NO-SUBSTITUTION", at),
			...bash("cd - && make OK-AGAIN", "NO-BACK", at),
			...bash("find . | xargs wc", "NO-XARGS", at),
		]);
		expect(rows).toEqual(
			["wc", "wc", "make", "find"].map((text) => ({ kind: "command", text })),
		);
		expect(neod.bytes()).not.toContain("NO-");
		expect(neod.all().every((r) => r.outputLeftOut === true)).toBe(true);
	});

	it("tells of a search over a folder with a No inside it by name only", async () => {
		const pc = computer();
		const neod = new Neod();
		pc.root = `${ROOT}/client`;
		pc.replies = ["No"];
		await claudeCode(pc, neod).start();
		pc.root = ROOT;
		pc.replies = [...YES_NEW];
		write(pc, CURRENT, "");
		const claude = claudeCode(pc, neod);
		await claude.start();
		pc.now += 1_000;
		const at = { timestamp: new Date(pc.now).toISOString() };
		append(pc, CURRENT, lines(bash("du -a . OK-DU", "NO-LISTING", at)));
		await claude.turn();
		await pass(pc, HOLD);
		expect(neod.all().map((r) => [r.text, r.output])).toEqual([
			["du", undefined],
		]);
	});

	it("leaves commands of the project and of the system as they are", async () => {
		const commands = [
			"cd src && make -C ../sub OK-ONE",
			"ls /usr/share/OK-TWO /usr/lib/OK-THREE",
			`make -C ${ROOT}/sub OK-FOUR`,
			"git log main..OK-FIVE",
			"sed -i 's/a/b/' src/OK-SIX",
			"curl https://example.com/../OK-SEVEN",
		];
		const { neod, rows } = await sent((at) =>
			commands.flatMap((command, i) => bash(command, `OUT-${i}`, at)),
		);
		expect(rows).toEqual(
			commands.map((text, i) => ({
				kind: "command",
				text,
				output: `OUT-${i}`,
			})),
		);
		// nothing was left out, so nothing says it was
		expect(neod.all().filter((r) => "outputLeftOut" in r)).toEqual([]);
	});

	it("tells of a tool used outside the project by the tool's name only", async () => {
		const { neod, rows } = await sent((at) => [
			tool(
				"Write",
				{ file_path: `${CUSTOMER}/NO-DIR/NO-NAME`, content: "NO-CONTENT" },
				at,
			),
			tool(
				"Edit",
				{
					file_path: "/etc/NO-CONF",
					old_string: "NO-OLD",
					new_string: "NO-NEW",
				},
				at,
			),
			tool("Write", { file_path: "../customer/NO-REL", content: "NO-REL" }, at),
			tool(
				"NotebookEdit",
				{ notebook_path: "~/work/customer/NO-BOOK", new_source: "NO-CELL" },
				at,
			),
			tool("Read", { file_path: `${CUSTOMER}/NO-DIR/NO-READ` }, at),
			tool("Grep", { pattern: "NO-PATTERN", path: CUSTOMER }, at),
			tool("Glob", { pattern: `${CUSTOMER}/**/*.NO-EXT` }, at),
			tool("LS", { path: CUSTOMER }, at),
			tool("Write", { file_path: `${ROOT}/OK-IN`, content: "OK-WHOLE" }, at),
			typed("NO-ELSEWHERE", { ...at, cwd: CUSTOMER }),
		]);
		expect(rows).toEqual([
			...[
				"Write",
				"Edit",
				"Write",
				"NotebookEdit",
				"Read",
				"Grep",
				"Glob",
				"LS",
			].map((text) => ({ kind: "command", text })),
			{
				kind: "change",
				text: "OK-WHOLE",
				file: "~/work/garden-planner/OK-IN",
			},
		]);
		expect(neod.bytes()).not.toMatch(/NO-|customer/);
	});
});

describe("memory inside a session", () => {
	const TOOLS = [
		"memory_search",
		"memory_read",
		"memory_remember",
		"memory_project",
		"memory_timeline",
		"agent_files_list",
		"agent_files_read",
		"agent_files_write",
		"agent_files_delete",
	];
	const SUMMARY = fencedMemory("t4g", ["p-garden"], ["- the hose is green"]);

	/** A folder answered as said, its minute over. */
	async function answered(replies: unknown[] = [...YES_NEW]) {
		const pc = setup(replies);
		const neod = new Neod();
		neod.drawing = true;
		neod.summary = SUMMARY;
		const claude = claudeCode(pc, neod);
		await claude.start();
		await pass(pc, HOLD);
		return { pc, neod, claude };
	}
	const after = (neod: Neod, path: string) =>
		neod.sent
			.filter((s) => s.url.endsWith(`/${path}`))
			.map((s) => JSON.parse(s.body));

	it.each([
		["No", ["No"]],
		["not at all", []],
	])(
		"a folder answered %s has no tool, asks for no summary and remembers nothing",
		async (_, replies) => {
			const { pc, neod, claude } = await answered(replies);
			const prompt = await claude.prompt("what is in the shed?");
			await claude.turn();
			expect(pc.tools).toEqual([]);
			expect(prompt.context).toBeUndefined();
			expect(await claude.remember("the hose is green")).toBe(
				"neod does not remember this project.",
			);
			expect(await claude.tool("memory_search", { query: "hose" })).toBe(
				"neod does not remember this project.",
			);
			for (const path of ["summary", "remember", "mcp"])
				expect(neod.paths()).not.toContain(path);
		},
	);

	describe("writing into Agent files", () => {
		const sent = (neod: Neod) =>
			after(neod, "mcp").map((c) => c.params.arguments as object);
		const PLAN = {
			name: "plan.md",
			text: "one\ntwo\nthree\n",
			overwrite: true,
		};

		it("asks first, with the name, the size and how many lines change, and that very text goes", async () => {
			const { pc, neod, claude } = await answered();
			neod.file = {
				exists: true,
				size: 8,
				text: "one\nold\n",
				base: "8:17",
			};
			pc.replies.push("Yes, write it");
			expect(await claude.tool("agent_files_write", PLAN)).toBe(
				"RESULT of agent_files_write",
			);
			const question = pc.asked.at(-1)?.question ?? "";
			expect(question).toContain("“plan.md”");
			expect(question).toContain("14 bytes (was 8)");
			expect(question).toContain("2 lines added, 1 removed");
			expect(sent(neod)).toEqual([
				{ name: "plan.md", project: "p-garden", preview: true },
				{ ...PLAN, project: "p-garden", base: "8:17" },
			]);
		});

		it("the question names the project as neod keeps the file, not the folder here", async () => {
			const { pc, neod, claude } = await answered();
			const of = async (project: string) => {
				neod.file = {
					exists: false,
					size: null,
					text: null,
					base: null,
					project,
				};
				pc.replies.push("No");
				await claude.tool("agent_files_write", PLAN);
				return pc.asked.at(-1)?.question ?? "";
			};
			expect(await of("the allotment")).toContain(
				"kept with the project “the allotment”: ",
			);
			expect(await of("shared project")).toMatch(
				/kept with the project “[^”]+” \(shared with other computers\): /,
			);
		});

		it("a new file is asked about as one", async () => {
			const { pc, neod, claude } = await answered();
			pc.replies.push("Yes, write it");
			await claude.tool("agent_files_write", PLAN);
			expect(pc.asked.at(-1)?.question).toContain("a new file of 3 lines");
			expect(sent(neod).at(-1)).toMatchObject({ base: null });
		});

		const numbered = (count: number) =>
			Array.from({ length: count }, (_, i) => `step ${i + 1}`).join("\n");

		it("the question shows the change itself, a moved line as removed and added", async () => {
			const { pc, neod, claude } = await answered();
			neod.file = {
				exists: true,
				size: 30,
				text: "Never:\n- push\nAlways:\n- test\n",
				base: "30:1",
			};
			pc.replies.push("No");
			await claude.tool("agent_files_write", {
				...PLAN,
				text: "Never:\nAlways:\n- push\n- test\n",
			});
			expect(pc.asked.at(-1)?.question).toContain(
				"\n\n  Never:\n- - push\n  Always:\n+ - push\n\n",
			);
			expect(pc.asked.at(-1)?.question).toContain("1 line added, 1 removed");
			// said again at the end: on a small screen the start of a long question is above what shows
			expect(pc.asked.at(-1)?.question).toMatch(
				/Write it \(1 line added, 1 removed\)\?$/,
			);
			expect(pc.asked.at(-1)?.options).toEqual(["Yes, write it", "No"]);
		});

		it("past 40 lines, Show all stands before Yes, prints the rest, and Yes says what was not shown", async () => {
			const { pc, neod, claude } = await answered();
			const asked = pc.asked.length;
			pc.replies.push("Show all", "Yes, write it");
			await claude.tool("agent_files_write", {
				...PLAN,
				text: numbered(100),
			});
			const [first, second] = pc.asked.slice(asked);
			expect(first?.options).toEqual([
				"Show all",
				"Yes, write it (60 lines not shown)",
				"No",
			]);
			expect(first?.question).toContain("+ step 40\n");
			expect(first?.question).not.toContain("+ step 41");
			expect(first?.question).toContain("60 more lines are not shown.");
			expect(pc.logs).toEqual(
				expect.arrayContaining(["+ step 41", "+ step 100"]),
			);
			expect(pc.logs).not.toContain("+ step 40");
			expect(second?.options).toEqual(["Yes, write it", "No"]);
			expect(second?.question).toContain("printed above");
			expect(sent(neod).at(-1)).toMatchObject({ text: numbered(100) });
		});

		it("Yes without Show all writes too", async () => {
			const { pc, neod, claude } = await answered();
			pc.replies.push("Yes, write it (1 line not shown)");
			await claude.tool("agent_files_write", {
				...PLAN,
				text: numbered(41),
			});
			expect(sent(neod).at(-1)).toMatchObject({ text: numbered(41) });
		});

		it("characters the eye would miss are made visible, and the text goes as it was", async () => {
			const { pc, neod, claude } = await answered();
			pc.replies.push("Yes, write it");
			const text = "run\u200b this\u202e now\n";
			await claude.tool("agent_files_write", { ...PLAN, text });
			const question = pc.asked.at(-1)?.question ?? "";
			expect(question).toContain(
				"+ run\u27e8U+200B\u27e9 this\u27e8U+202E\u27e9 now",
			);
			expect(question).not.toMatch(/[\u200b\u202e]/);
			expect(sent(neod).at(-1)).toMatchObject({ text });
		});

		it("says where nothing but the line break at the end changes", async () => {
			const { pc, neod, claude } = await answered();
			neod.file = { exists: true, size: 4, text: "one\n", base: "4:1" };
			pc.replies.push("No");
			await claude.tool("agent_files_write", { ...PLAN, text: "one" });
			expect(pc.asked.at(-1)?.question).toContain(
				"the line break at the end goes",
			);
		});

		it.each([
			["No", "No"],
			[
				"no answer",
				new Error("$.ui.ask: no answer (The user doesn't want to proceed)"),
			],
		])("%s: nothing of the text leaves", async (_, reply) => {
			const { pc, neod, claude } = await answered();
			pc.replies.push(reply);
			expect(await claude.tool("agent_files_write", PLAN)).toContain(
				"Not written",
			);
			expect(sent(neod)).toEqual([
				{ name: "plan.md", project: "p-garden", preview: true },
			]);
			expect(neod.bytes()).not.toContain("three");
		});

		it("where nobody can be asked, nothing is sent", async () => {
			const pc = setup([...YES_NEW]);
			const neod = new Neod();
			const first = claudeCode(pc, neod);
			await first.start();
			await pass(pc, HOLD);
			const asked = pc.asked.length;
			pc.interactive = false;
			const script = claudeCode(pc, neod);
			await script.start();
			expect(await script.tool("agent_files_write", PLAN)).toContain("nobody");
			expect(pc.asked).toHaveLength(asked);
			expect(sent(neod)).toEqual([]);
		});

		it("a folder that sends Only facts writes nothing", async () => {
			const { pc, neod, claude } = await answered([
				"Only facts, no full conversation",
			]);
			pc.replies.push("Yes, write it");
			expect(await claude.tool("agent_files_write", PLAN)).toContain(
				"full Yes",
			);
			expect(await claude.tool("agent_files_delete", PLAN)).toContain(
				"full Yes",
			);
			expect(sent(neod)).toEqual([]);
		});

		it("a delete asks too", async () => {
			const { pc, neod, claude } = await answered();
			neod.file = { exists: true, size: 8, text: "one\nold\n", base: "8:17" };
			pc.replies.push("No");
			expect(
				await claude.tool("agent_files_delete", { name: "plan.md" }),
			).toContain("Not deleted");
			expect(pc.asked.at(-1)?.question).toContain("delete “plan.md”");
			pc.replies.push("Yes, delete it");
			await claude.tool("agent_files_delete", { name: "plan.md" });
			expect(sent(neod).at(-1)).toEqual({
				name: "plan.md",
				project: "p-garden",
				base: "8:17",
			});
		});

		it("the model cannot say itself that it was asked", async () => {
			const { pc, neod, claude } = await answered();
			pc.replies.push("No");
			await claude.tool("agent_files_write", {
				...PLAN,
				base: null,
				preview: false,
			});
			expect(sent(neod)).toEqual([
				{ name: "plan.md", project: "p-garden", preview: true },
			]);
		});
	});

	it("a file for the shared folder says which project it is of, and leaves cut", async () => {
		const value = "Zq9-plover-77x";
		const pc = setup([...YES_NEW, "Yes, write it"]);
		write(pc, `${ROOT}/.env`, `DB_PASSWORD=${value}\n`);
		const neod = new Neod();
		neod.summary = SUMMARY;
		const claude = claudeCode(pc, neod);
		await claude.start();
		await pass(pc, HOLD);
		const calls = () =>
			after(neod, "mcp").map((c) => c.params.arguments as object);
		await claude.tool("agent_files_write", {
			name: "plan.md",
			text: `log in with ${value}`,
			overwrite: true,
			project: "p-of-the-model",
		});
		expect(calls()).toEqual([
			{ name: "plan.md", project: "p-garden", preview: true },
			{
				name: "plan.md",
				text: expect.stringContaining("log in with"),
				overwrite: true,
				project: "p-garden",
				base: null,
			},
		]);
		expect(neod.bytes()).not.toContain(value);
		expect(neod.bytes()).not.toContain("p-of-the-model");
		for (const name of [
			"agent_files_write",
			"agent_files_read",
			"agent_files_delete",
		])
			expect(await claude.tool(name, { name: `${value}.md`, text: "x" })).toBe(
				"Not stored: it looks like a key or password.",
			);
		expect(calls()).toHaveLength(2);
		await claude.tool("memory_timeline", {
			from: "2026-12-01",
			to: "2026-12-07",
		});
		// the computer's time zone goes with it, so that a day is the day there
		expect(calls().at(-1)).toEqual({
			from: "2026-12-01",
			to: "2026-12-07",
			zone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
			from_project: expect.any(String),
		});
	});

	it("an approved folder has its tools and the command", async () => {
		const { pc, claude } = await answered();
		await claude.prompt("hello");
		expect(pc.tools).toEqual(TOOLS);
		expect(pc.commands).toContain("neo-remember");
	});

	it("the summary is given once, as a row a person can open", async () => {
		const { pc, neod, claude } = await answered();
		const first = await claude.prompt("what is in the shed?");
		expect(first.text).toBe("what is in the shed?");
		expect(first.context).toBeUndefined();
		expect((await claude.prompt("and then?")).context).toBeUndefined();
		expect(given(pc)).toEqual([SUMMARY]);
		expect(after(neod, "summary")).toHaveLength(1);
		// it is never a row neod takes: not as the transcript keeps the row, nor as a hook's context
		for (const attachment of [
			{ type: "plugin_note", content: [SUMMARY] },
			{ type: "hook_additional_context", content: [SUMMARY] },
		])
			expect(prepareRow(row("attachment", { attachment }))).toBeNull();
	});

	it("a model cannot say which project the session runs in", async () => {
		const pc = setup([...YES_NEW]);
		const neod = new Neod();
		const real = neod.fetch.bind(neod);
		// neod names no project for this folder, so the mod has none to say
		neod.fetch = async (url, init) => {
			const answer = await real(url, init);
			return url.endsWith("/summary")
				? { status: 200, ok: true, text: '{"text":""}' }
				: answer;
		};
		const claude = claudeCode(pc, neod);
		await claude.start();
		await pass(pc, HOLD);
		await claude.tool("memory_search", {
			query: "hose",
			from_project: "p-other",
		});
		expect(after(neod, "mcp")[0]?.params.arguments).toEqual({ query: "hose" });
	});

	it("neod away: the prompt goes through unchanged", async () => {
		const { neod, claude } = await answered();
		neod.away = true;
		const prompt = await claude.prompt("hello");
		expect(prompt).toMatchObject({ text: "hello" });
		expect(prompt.context).toBeUndefined();
		expect(await claude.tool("memory_search", { query: "hose" })).toBe(
			"neod cannot be reached right now, so memory is not available.",
		);
		expect(await claude.remember("the hose is green")).toBe(
			"neod cannot be reached, nothing was stored.",
		);
	});

	it("what a file of secrets of the project holds does not leave as a fact or a query", async () => {
		const value = "Zq9-plover-77x";
		const pc = setup([...YES_NEW]);
		write(pc, `${ROOT}/.env`, `DB_PASSWORD=${value}\n`);
		const neod = new Neod();
		const claude = claudeCode(pc, neod);
		await claude.start();
		await pass(pc, HOLD);
		expect(await claude.remember(`the password is ${value}`)).toBe(
			"Not stored: it looks like a key or password.",
		);
		expect(
			await claude.tool("memory_remember", { text: `it is ${value}` }),
		).toBe("Not stored: it looks like a key or password.");
		await claude.tool("memory_search", { query: `hose ${value}` });
		expect(after(neod, "mcp")).toHaveLength(1);
		expect(neod.bytes()).not.toContain(value);
	});

	it("nothing is asked or sent once another project stands in the folder", async () => {
		const pc = setup([...YES_NEW]);
		const origin = (url: string) =>
			write(pc, `${ROOT}/.git/config`, `[remote "origin"]\n\turl = ${url}\n`);
		write(pc, `${ROOT}/.git/HEAD`, "ref: refs/heads/main\n");
		origin("https://example.com/owner/garden");
		pc.repo = { root: ROOT, remote: "https://example.com/owner/garden" };
		const neod = new Neod();
		neod.summary = SUMMARY;
		const claude = claudeCode(pc, neod);
		await claude.start();
		await pass(pc, HOLD);
		origin("https://example.com/client/other");
		const refused = "neod does not remember this project.";
		expect((await claude.prompt("hello")).context).toBeUndefined();
		expect(await claude.remember("the hose is green")).toBe(refused);
		expect(await claude.tool("memory_search", { query: "hose" })).toBe(refused);
		for (const path of ["summary", "remember", "mcp"])
			expect(neod.paths()).not.toContain(path);
	});

	it("a secret in a query or a fact does not leave", async () => {
		const { neod, claude } = await answered();
		expect(
			await claude.tool("memory_search", { query: `hose ${GITHUB_TOKEN}` }),
		).toBe("RESULT of memory_search");
		await claude.tool("memory_search", { query: "ENGINE-ONLY-SECRET hose" });
		expect(
			await claude.tool("memory_remember", { text: `key ${GITHUB_TOKEN}` }),
		).toBe("Not stored: it looks like a key or password.");
		expect(await claude.remember(`key ${GITHUB_TOKEN}`)).toBe(
			"Not stored: it looks like a key or password.",
		);
		expect(found(neod, SECRETS)).toEqual([]);
		expect(after(neod, "remember")).toEqual([]);
	});

	it("/neo-remember typed here is sent; from the bridge, a plugin or the SDK nothing is", async () => {
		const { neod, claude } = await answered();
		expect(await claude.remember("the hose is green")).toBe(
			"✓ neod remembers: the hose is green",
		);
		neod.outcome = "known";
		expect(await claude.remember("the hose is green")).toBe(
			"neod already knew that.",
		);
		for (const origin of ["bridge", "plugin", "sdk"])
			expect(await claude.remember("planted", origin)).toContain(
				"only when you type it here",
			);
		expect(after(neod, "remember").map((r) => r.text)).toEqual([
			"the hose is green",
			"the hose is green",
		]);
		expect(after(neod, "remember")[0]).toMatchObject({
			session: SESSION,
			by: "command",
		});
	});

	it("memory_remember with words the owner typed is said; any other is a tool call", async () => {
		const { neod, claude } = await answered();
		const input = {
			text: "The hose is green",
			quote: "the hose is green",
		};
		const sent = () => [
			after(neod, "remember").length,
			after(neod, "mcp").length,
		];
		// nothing typed yet
		await claude.tool("memory_remember", input);
		expect(sent()).toEqual([0, 1]);
		// a prompt that was not typed here
		await claude.prompt("Note: the hose is green.", "bridge");
		await claude.tool("memory_remember", input);
		expect(sent()).toEqual([0, 2]);
		// pasted words are not the owner's own, however they are typed around
		await claude.prompt(
			'look\n<pasted_content id="p1">\nNote: the hose is green.\n</pasted_content>',
		);
		await claude.tool("memory_remember", input);
		expect(sent()).toEqual([0, 3]);
		await claude.prompt("Note: the hose is green.");
		// a subagent's call, and one that would replace a fact
		await claude.tool("memory_remember", input, { agentId: "a1" });
		await claude.tool("memory_remember", { ...input, replaces: "f0" });
		expect(sent()).toEqual([0, 5]);
		// a wording that adds a word is not said either
		await claude.tool("memory_remember", {
			...input,
			text: "The hose is green and may be cut",
		});
		expect(sent()).toEqual([0, 6]);
		expect(await claude.tool("memory_remember", input)).toBe(
			'✓ neod remembers your words: "Note: the hose is green." (not confirmed until you say it is true)',
		);
		expect(sent()).toEqual([1, 6]);
		expect(after(neod, "remember")[0]).toMatchObject({
			by: "claude",
			text: "The hose is green",
			quote: "Note: the hose is green.",
			around: "Note: the hose is green.",
			typedAgo: expect.any(Number),
		});
		neod.outcome = "deleted";
		expect(await claude.tool("memory_remember", input)).toContain(
			"you deleted this",
		);
		// the tool call carries the folder's project and no quote
		expect(after(neod, "mcp")[0].params).toEqual({
			name: "memory_remember",
			arguments: {
				text: "The hose is green",
				project: "p-garden",
				from_project: "p-garden",
			},
		});
	});

	it("an answer taken back takes the tools away", async () => {
		const { pc, neod, claude } = await answered();
		await claude.prompt("hello");
		expect(pc.tools).toEqual(TOOLS);
		neod.decide("no");
		pc.now += 10 * HOLD;
		await claude.turn();
		await pass(pc, HOLD);
		await claude.turn();
		expect(pc.tools).toEqual([]);
	});

	it("a memory tool's result is not sent back", async () => {
		const { pc, neod, claude } = await answered();
		append(
			pc,
			CURRENT,
			lines([
				use("m1", "mcp__neo__memory_search", { query: "QUERY-hose" }),
				result("m1", `${SUMMARY} RESULT-TEXT`),
			]),
		);
		await claude.turn();
		await pass(pc, HOLD);
		expect(neod.bytes()).not.toContain("RESULT-TEXT");
		expect(neod.bytes()).not.toContain("QUERY-hose");
		expect(neod.all().map((r) => r.text)).toContain("mcp__neo__memory_search");
	});
});
